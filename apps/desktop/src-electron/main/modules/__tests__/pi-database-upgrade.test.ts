import MAIN_SCHEMA_SQL from "@tau/db-schema/schema/main.sql?raw";
import { beforeAll, beforeEach, afterEach, expect, it, vi } from "vitest";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { installDatabaseDownload } from "../database-download";
import { installLibraryDownload } from "../../services/library-storage/sync-download";
import {
  libraryDatabaseFiles,
  probeLegacyLibrary,
} from "../../services/library-storage/database-files";
import { libraryRegistry } from "../../services/library-storage/host";
import { acquireDatabaseSyncLock } from "@tau/db-schema/sync";
import { must } from "../../test-support";
const paths = vi.hoisted(() => ({
  root: "",
  handlers: new Map<string, (...args: any[]) => any>(),
  embed: vi.fn(async (_config: unknown, texts: string[]) => texts.map(() => [1, 0])),
  windows: [] as Array<{
    isDestroyed: () => boolean;
    webContents: { send: (channel: string, payload: unknown) => void };
  }>,
}));
vi.mock("../embedding-service", () => ({ default: { embedTexts: paths.embed } }));
vi.mock("../../utils/PathUtil", () => ({
  default: { getAppDir: () => paths.root, getHomeDir: () => paths.root },
}));
vi.mock("electron", () => ({
  app: {
    getPath: () => paths.root,
    getVersion: () => "test",
    getAppPath: () => paths.root,
    isPackaged: false,
    on: vi.fn(),
    off: vi.fn(),
    whenReady: async () => {},
  },
  BrowserWindow: {
    getAllWindows: () => paths.windows,
    getFocusedWindow: () => null,
    fromWebContents: (sender: { id?: number }) => ({ id: sender.id ?? 1 }),
  },
  ipcMain: {
    handle: (name: string, handler: (...args: any[]) => any) => paths.handlers.set(name, handler),
    removeHandler: (name: string) => paths.handlers.delete(name),
    on: vi.fn(),
  },
  protocol: {},
  shell: {},
  nativeTheme: {},
  session: {},
}));
// 完整宿主的冷加载属于夹具准备，避免超时后旧用例继续操作下一份临时资料库。
beforeAll(async () => {
  paths.root = mkdtempSync(join(tmpdir(), "pi-database-binding-"));
  await import("../database");
  await import("../main-content-index-db");
  await import("../main-content-vec-index-queue");
}, 60_000);
async function registerLibraries(names: string[]) {
  for (const name of names) {
    const filename = join(paths.root, name.endsWith(".db") ? name : name + ".db");
    if (!existsSync(filename)) new Database(filename).close();
  }
  const { libraryRegistry } = await import("../../services/library-storage/host");
  await libraryRegistry.registerLegacy(names);
  const { initLocalContent } = await import("../content-runtime/composition");
  initLocalContent();
}
async function closeLibraryRuntimes() {
  (await import("../content-runtime/composition")).shutdownLocalContent();
  (await import("../whiteboard-documents")).default.shutdown();
}
beforeEach(async () => {
  (await import("../content-runtime/composition")).initLocalContent();
});
afterEach(closeLibraryRuntimes);
async function registerFixture(name: string, trackSource = true) {
  const filename = join(paths.root, name);
  if (!existsSync(filename)) await libraryDatabaseFiles.create(filename);
  const source = trackSource ? await probeLegacyLibrary(filename) : undefined;
  await libraryRegistry.registerLegacy([{ name, ...source }]);
}
it("真实数据库 IPC 按会话库执行，checkpoint 被占用时拒绝关闭", async () => {
  const { default: database } = await import("../database");
  const a = new Database(join(paths.root, "a.db"), { timeout: 1 });
  const b = new Database(join(paths.root, "b.db"));
  for (const db of [a, b]) db.exec(MAIN_SCHEMA_SQL);
  await registerLibraries(["a", "b"]);
  const legacy = a
    .prepare(
      "INSERT INTO operation(operation_time,operation_id,operation_content_type,operation_action)VALUES(1,42,'legacy-no-owner','update')"
    )
    .run().lastInsertRowid;
  a.prepare("UPDATE operation SET subject=NULL WHERE id=?").run(legacy);
  a.pragma("journal_mode=WAL");
  a.pragma("wal_checkpoint(TRUNCATE)");
  database.databases.set("a", a);
  await registerFixture("a.db");
  await registerFixture("b.db");
  database.databases.set("b", b);
  database.windowToDatabase.set(1, "b");
  let reader: Database.Database | undefined;
  try {
    await database.init();
    const create = must(
      paths.handlers.get("content:create"),
      "paths.handlers.get('content:create')"
    );
    const scope = {
      toolDatabaseName: "a",
      toolDatabaseConnection: database.commandConnection("a").connectionId,
    };
    await create({ sender: {} }, { content: [], count: 1 }, scope);
    expect(a.prepare("SELECT COUNT(*) AS n FROM contents").get()).toEqual({ n: 1 });
    expect(b.prepare("SELECT COUNT(*) AS n FROM contents").get()).toEqual({ n: 0 });
    await vi.waitFor(() => {
      expect(a.prepare("SELECT COUNT(*) FROM operation WHERE id=?").pluck().get(legacy)).toBe(0);
      expect(
        a
          .prepare("SELECT SUM(count) FROM operation_daily_actor_counts WHERE date='1970-01-01'")
          .pluck()
          .get()
      ).toBe(1);
    });
    a.pragma("wal_checkpoint(TRUNCATE)");
    reader = new Database(join(paths.root, "a.db"));
    reader.exec("BEGIN");
    reader.prepare("SELECT * FROM contents").all();
    await create({ sender: {} }, { content: [], count: 1 }, scope);
    expect(database.forceCheckpoint("a")).toBe(false);
    await expect(
      must(paths.handlers.get("close-database"), "paths.handlers.get('close-database')")({}, "a")
    ).rejects.toThrow("不能安全关闭");
    expect(a.open).toBe(true);
    reader.exec("ROLLBACK");
    reader.close();
    reader = undefined;
    expect(database.forceCheckpoint("a")).toBe(true);
    const pendingIndex = database.ensureIndexDatabaseReady("a", "temporarily-closed");
    database.databases.delete("a");
    try {
      expect(await pendingIndex).toBeNull();
    } finally {
      database.databases.set("a", a);
    }
    expect(await database.ensureIndexDatabaseReady("a", "reconnected")).not.toBeNull();
  } finally {
    reader?.close();
    await (await import("../main-content-index-db")).default.closeDatabase("a");
    a.close();
    b.close();
    database.databases.clear();
    database.windowToDatabase.clear();
    paths.handlers.clear();
    await closeLibraryRuntimes();
    rmSync(paths.root, { recursive: true, force: true });
  }
});

it("覆盖拒绝其他窗口及重载后迟到的旧请求，重连不切换活动库", async () => {
  paths.root = mkdtempSync(join(tmpdir(), "database-overwrite-"));
  await registerLibraries(["A.db", "B.db", "candidate.db"]);
  const { default: database } = await import("../database");
  const { default: indexManager } = await import("../main-content-index-db");
  await database.init();
  const connect = must(
    paths.handlers.get("create-or-connect-database"),
    "paths.handlers.get('create-or-connect-database')"
  );
  const save = must(
    paths.handlers.get("home-layout:save"),
    "paths.handlers.get('home-layout:save')"
  );
  const a = { sender: { id: 1 } },
    b = { sender: { id: 2 } };
  await registerFixture("A.db");
  await registerFixture("B.db");
  await registerFixture("candidate.db");
  try {
    const original = await connect(a, "A.db", false, "normal");
    await database.closeForSync("A.db");
    const uploaded = await connect(a, "A.db", false, "normal", "sync_upload_reconnect");
    expect(uploaded.connectionId).toBe(original.connectionId);
    await connect(b, "B.db", false, "normal");
    const old = must(database.getDatabase("A.db"), "database.getDatabase('A.db')");
    const queued = {
      toolDatabaseName: "A.db",
      toolDatabaseConnection: original.connectionId,
    };
    await save(b, [{ id: "旧修改", hidden: false }], queued);
    const candidate = await database.openDatabase("candidate.db", "normal");
    candidate.prepare("INSERT INTO home_panel_layout VALUES('协调端',0,0,1)").run();
    candidate.close();
    const release = acquireDatabaseSyncLock(libraryRegistry.databasePath("A.db"));
    try {
      await database.closeForSync("A.db", true);
      renameSync(join(paths.root, "candidate.db"), join(paths.root, "A.db.download.tmp"));
      await installLibraryDownload(libraryRegistry, "A.db", false);
      await database.reconnectForSync("A.db", "sync_download_reconnect");
    } finally {
      release();
    }
    expect(old.open).toBe(false);
    expect(database.getCurrentDatabaseName()).toBe("B.db");
    expect(database.windowToDatabase.get(2)).toBe("B.db");
    await expect(save(b, [{ id: "旧修改", hidden: false }], queued)).rejects.toThrow(
      "CONNECTION_CHANGED"
    );
    await expect(save(b, [], { toolDatabaseName: "A.db" })).rejects.toThrow("CONNECTION_CHANGED");
    expect(
      must(database.getDatabase("A.db"), "database.getDatabase('A.db')")
        .prepare("SELECT panel_id FROM home_panel_layout")
        .all()
    ).toEqual([{ panel_id: "协调端" }]);
    const current = await connect(a, "A.db", false, "normal");
    expect(database.getCurrentDatabaseName()).toBe("B.db");
    await expect(save(a, [], queued)).rejects.toThrow("CONNECTION_CHANGED");
    await save(a, [{ id: "新编辑", hidden: false }], {
      toolDatabaseName: "A.db",
      toolDatabaseConnection: current.connectionId,
    });
    expect(
      must(database.getDatabase("A.db"), "database.getDatabase('A.db')")
        .prepare("SELECT panel_id FROM home_panel_layout")
        .all()
    ).toEqual([{ panel_id: "新编辑" }]);
  } finally {
    for (const [name, db] of database.databases) {
      await indexManager.closeDatabase(name);
      if (db.open) db.close();
    }
    database.databases.clear();
    database.windowToDatabase.clear();
    paths.handlers.clear();
    await closeLibraryRuntimes();
    rmSync(paths.root, { recursive: true, force: true });
  }
});

it.each(["connect", "download"])("%s：版本标记缺失不阻止开库且保留旧聊天表", async source => {
  paths.root = mkdtempSync(join(tmpdir(), "pi-legacy-guard-"));
  const file = join(paths.root, "data.db");
  const legacy = new Database(file);
  legacy.exec(
    "CREATE TABLE chat_message(id INTEGER PRIMARY KEY, create_time INTEGER, update_time INTEGER, messages TEXT)"
  );
  legacy.close();
  await registerFixture("data.db");
  const { default: database } = await import("../database");
  const { default: indexManager } = await import("../main-content-index-db");
  await database.init();
  const open = vi.spyOn(database, "openDatabase");
  const connect = () =>
    source === "download"
      ? database.reconnectForSync("data", "sync_download_reconnect")
      : must(
          paths.handlers.get("create-or-connect-database"),
          "paths.handlers.get('create-or-connect-database')"
        )({ sender: {} }, "data");
  try {
    await Promise.all([connect(), connect()]);
    const opened = await Promise.all(
      open.mock.results.filter(result => result.type === "return").map(result => result.value)
    );
    expect(new Set(opened)).toEqual(new Set([database.getDatabase("data")]));
    expect(database.getDatabase("data")?.open).toBe(true);
    // 开库补齐标记，不删除已有业务表。
    const verify = new Database(file);
    try {
      expect(verify.prepare("SELECT COUNT(*) AS n FROM chat_message").get()).toEqual({ n: 0 });
    } finally {
      verify.close();
    }
  } finally {
    open.mockRestore();
    await indexManager.closeDatabase("data");
    for (const db of database.databases.values()) if (db.open) db.close();
    database.databases.clear();
    database.windowToDatabase.clear();
    paths.handlers.clear();
    await closeLibraryRuntimes();
    rmSync(paths.root, { recursive: true, force: true });
  }
});

it("同内容覆盖复用向量，原始字段变化后只补变化条目", async () => {
  paths.root = mkdtempSync(join(tmpdir(), "database-download-index-"));
  await registerLibraries(["data.db"]);
  const { default: database } = await import("../database");
  const { default: indexManager } = await import("../main-content-index-db");
  const { default: queue } = await import("../main-content-vec-index-queue");
  const { default: ContentTable } = await import("../tables/content");
  const { resolveEmbeddingConfig } = await import("../../utils/embedding-config");
  const file = join(paths.root, "data.db");
  const staged = `${file}.download.tmp`;
  const setting = {
    embedding: {
      active: { provider: "local" as const, model: "test", dimensions: 2 },
      local: { source: "modelscope" as const, batchSize: 8, devicePolicy: "auto" as const },
      plugins: {},
    },
  };
  writeFileSync(join(paths.root, "setting.json"), JSON.stringify(setting));
  const embeddingConfig = resolveEmbeddingConfig(setting);
  if (!embeddingConfig) throw new Error("测试嵌入配置无效");
  const read = vi.spyOn(ContentTable, "readText").mockImplementation(async (_db, id) => ({
    content: `正文 ${id}`,
    sections: [
      {
        chunkIndex: 0,
        headingPath: "",
        text: `正文 ${id}`,
        blockStart: 0,
        blockEnd: 0,
        charCount: 4,
        embeddingText: `正文 ${id}`,
      },
    ],
  }));
  await registerFixture("data.db");
  let main = await database.openDatabase("data.db", "normal");
  try {
    main.exec(`
      INSERT INTO contents(id,create_time,update_time,content) VALUES
        (1,1,1,'["旧正文"]'), (2,1,1,'["相同正文"]'), (3,1,1,'["要删除"]');
      INSERT INTO cards(id,create_time,update_time,content_id) VALUES
        (1,1,1,1), (2,1,1,2), (3,1,1,3);
    `);
    main.prepare("VACUUM INTO ?").run(staged);
    main.close();
    const index = indexManager.getDatabase("data.db");
    index.exec(`
      INSERT INTO vec_documents(prefixed_id,update_time,content,type,chunk_index,vec_embedding)
      VALUES ('card:1',1.0,'旧正文','card',0,'[1,0]'),
             ('card:2',1.0,'相同正文','card',0,'[1,0]'),
             ('card:3',1.0,'要删除','card',0,'[1,0]');
      INSERT INTO content_sections VALUES ('card:2',1,0,'',0,0,4,'相同正文');
    `);
    await indexManager.closeDatabase("data.db");
    rmSync(join(paths.root, "setting.json"));
    indexManager.ensureReady("data.db");
    expect(
      indexManager
        .getDatabase("data.db")
        .prepare("SELECT count(*) FROM vec_documents")
        .pluck()
        .get()
    ).toBe(3);
    await indexManager.closeDatabase("data.db");

    const install = async () => {
      await indexManager.prepareDownload("data.db", file, staged);
      installDatabaseDownload(file, staged, "");
      main = await database.openDatabase("data.db", "normal");
      database.databases.set("data.db", main);
    };
    const reconcile = () =>
      queue.reconcileByPolicy({
        mainDbName: "data.db",
        embeddingConfig,
        fingerprintChanged: false,
        autoIndex: true,
        reason: "sync_download_reconnect",
      });
    paths.embed.mockClear();
    await install();
    expect(await reconcile()).toMatchObject({ queued: 0, indexed: 0 });
    expect(read).not.toHaveBeenCalled();
    expect(paths.embed).not.toHaveBeenCalled();

    main.prepare("VACUUM INTO ?").run(staged);
    await database.closeForSync("data.db", true);
    await indexManager.closeDatabase("data.db");
    const candidate = new Database(staged);
    candidate.exec(`
      UPDATE contents SET content='["变更正文"]' WHERE id=1;
      UPDATE contents SET update_time=2 WHERE id=2;
      DELETE FROM cards WHERE id=3;
    `);
    candidate.close();
    await install();
    const installed = indexManager.getDatabase("data.db");
    expect(installed.prepare("SELECT prefixed_id,update_time FROM vec_documents").all()).toEqual([
      { prefixed_id: "card:2", update_time: 2 },
    ]);
    expect(
      installed
        .prepare("SELECT update_time FROM content_sections WHERE prefixed_id='card:2'")
        .pluck()
        .get()
    ).toBe(2);
    expect(await reconcile()).toMatchObject({ queued: 1, indexed: 1 });
    expect(paths.embed).toHaveBeenCalledTimes(1);
  } finally {
    read.mockRestore();
    if (main.open) main.close();
    await indexManager.closeDatabase("data.db");
    database.databases.delete("data.db");
    await closeLibraryRuntimes();
    rmSync(paths.root, { recursive: true, force: true });
  }
});

it.skipIf(process.env.TAU_DATABASE_RECONNECT_STRESS !== "1")(
  "真实 SQLite 连续覆盖向全部窗口发布新连接，并发读写拒绝所有旧连接",
  async () => {
    paths.root = mkdtempSync(join(tmpdir(), "database-reconnect-stress-"));
    await registerLibraries(["A.db", "B.db", "candidate.db"]);
    const { default: database } = await import("../database");
    const { default: indexManager } = await import("../main-content-index-db");
    await database.init();
    const connect = must(paths.handlers.get("create-or-connect-database"), "connect handler");
    const readCalendars = must(paths.handlers.get("calendar:get-all"), "calendar handler");
    const readGroups = must(paths.handlers.get("calendar-group:get-all"), "calendar group handler");
    const readDecks = must(paths.handlers.get("flashcard:list-decks"), "flashcard handler");
    const readEvents = must(
      paths.handlers.get("calendar-event:get-by-date-range"),
      "events handler"
    );
    const save = must(paths.handlers.get("home-layout:save"), "save handler");
    const owner = { sender: { id: 1 } };
    const other = { sender: { id: 2 } };
    const broadcasts: Array<{ databaseName: string; connectionId: string }>[] = [[], []];
    const rounds = 100;
    const readers = 16;
    const oldScopes: Array<{ toolDatabaseName: string; toolDatabaseConnection: string }> = [];
    await registerFixture("A.db");
    await registerFixture("B.db");
    try {
      let current = await connect(owner, "A.db", false, "normal");
      const otherConnection = await connect(other, "B.db", false, "normal");
      await save(other, [{ id: "other-library", hidden: false }], {
        toolDatabaseName: "B.db",
        toolDatabaseConnection: otherConnection.connectionId,
      });
      paths.windows = broadcasts.map(messages => ({
        isDestroyed: () => false,
        webContents: {
          send: (channel: string, payload: unknown) => {
            if (channel === "database:sync-reconnected") messages.push(payload as typeof current);
          },
        },
      }));
      for (let round = 0; round < rounds; round++) {
        oldScopes.push({ toolDatabaseName: "A.db", toolDatabaseConnection: current.connectionId });
        await registerFixture("candidate.db", false);
        const candidate = await database.openDatabase("candidate.db", "normal");
        candidate
          .prepare("INSERT INTO calendar(create_time,update_time,title,color) VALUES(1,1,?,'blue')")
          .run(`replacement-${round}`);
        candidate.close();
        const release = acquireDatabaseSyncLock(libraryRegistry.databasePath("A.db"));
        try {
          await database.closeForSync("A.db", true);
          renameSync(join(paths.root, "candidate.db"), join(paths.root, "A.db.download.tmp"));
          await installLibraryDownload(libraryRegistry, "A.db", false);
          await database.reconnectForSync("A.db", "sync_download_reconnect");
        } finally {
          release();
        }
        current = database.commandConnection("A.db");
        for (const messages of broadcasts) expect(messages.at(-1)).toEqual(current);
        expect(database.commandConnection("B.db")).toEqual(otherConnection);
        expect(database.getCurrentDatabaseName()).toBe("B.db");
        const scope = { toolDatabaseName: "A.db", toolDatabaseConnection: current.connectionId };
        await Promise.all(
          Array.from({ length: readers }, async (_, index) => {
            const [calendars] = await Promise.all([
              readCalendars(index % 2 ? other : owner, scope),
              readGroups(owner, scope),
              readDecks(other, scope),
              readEvents(owner, 0, Date.now(), [], scope),
            ]);
            expect(
              calendars
                .filter((calendar: { title: string }) => calendar.title.startsWith("replacement-"))
                .map((calendar: { title: string }) => calendar.title)
            ).toEqual([`replacement-${round}`]);
          })
        );
        const stale = oldScopes[round % oldScopes.length];
        await expect(save(other, [{ id: "stale", hidden: false }], stale)).rejects.toThrow(
          "CONNECTION_CHANGED"
        );
        await save(owner, [{ id: `current-${round}`, hidden: false }], scope);
        expect(
          database.getDatabase("A.db")?.prepare("SELECT panel_id FROM home_panel_layout").all()
        ).toEqual([{ panel_id: `current-${round}` }]);
        expect(
          database.getDatabase("B.db")?.prepare("SELECT panel_id FROM home_panel_layout").all()
        ).toEqual([{ panel_id: "other-library" }]);
      }
      for (const stale of oldScopes)
        await expect(readCalendars(other, stale)).rejects.toThrow("CONNECTION_CHANGED");
      for (const messages of broadcasts) expect(messages).toHaveLength(rounds);
      console.info(
        `[database-reconnect sqlite stress] rounds=${rounds}, concurrentReaders=${readers}, reads=${rounds * readers * 4}, writes=${rounds}, staleRejected=${rounds * 2}, windows=${broadcasts.length}`
      );
    } finally {
      paths.windows = [];
      for (const [name, db] of database.databases) {
        await indexManager.closeDatabase(name);
        if (db.open) db.close();
      }
      database.databases.clear();
      database.windowToDatabase.clear();
      paths.handlers.clear();
      await closeLibraryRuntimes();
      rmSync(paths.root, { recursive: true, force: true });
    }
  },
  120_000
);

it.each(["open", "close", "replace", "reconnect", "upload", "upload-lock"])(
  "%s在整理或历史归档前拒绝旧捕获材料，原库和本机代次保全",
  async action => {
    const material = process.env.TAU_REPLICA_GUARD_COPY;
    paths.root = material
      ? resolve("../../output/replica-business/closed-guard", randomUUID())
      : mkdtempSync(join(tmpdir(), "replica-opening-guard-"));
    mkdirSync(paths.root, { recursive: true });
    const file = join(paths.root, "data.db");
    if (material) copyFileSync(material, file);
    const original = new Database(file);
    if (!material) {
      original.exec(MAIN_SCHEMA_SQL);
      original.exec("INSERT INTO library_identity VALUES(1,'old-library','baseline',NULL,1)");
    }
    const batch =
      (original
        .prepare("SELECT COALESCE(MAX(id),0) FROM replica_capture_batches")
        .safeIntegers()
        .pluck()
        .get() as bigint) + 1n;
    original
      .prepare("INSERT INTO replica_capture_batches VALUES(?,'unconfirmed','{}',1,1,?)")
      .run(batch, "c".repeat(64));
    original
      .prepare("INSERT INTO replica_capture_parts VALUES(?,0,x'01',?)")
      .run(batch, "c".repeat(64));
    original.close();
    await registerLibraries(["data.db"]);
    const before = readFileSync(file);
    const { default: database } = await import("../database");
    const { getPluginRegistry } = await import("../../services/plugin-workspaces");
    const registration = await getPluginRegistry().changeScope("data.db", "original-file");
    try {
      if (action === "upload") await database.init();
      const run = () =>
        action === "upload"
          ? must(paths.handlers.get("close-database"), "close-database")({}, "data.db", false)
          : action === "upload-lock"
            ? import("../pi-session-host").then(({ default: sessions }) =>
                sessions.acquireLibraryForSync("data.db")
              )
            : action === "open"
              ? database.openDatabase("data.db", "maintenance")
              : action === "reconnect"
                ? database.reconnectForSync("data.db", "sync_download_reconnect")
                : database.closeForSync("data.db", action === "replace");
      await expect(run()).rejects.toThrow(
        action === "open" || action === "close"
          ? "REPLICA_REGISTRATION_MIGRATION_REQUIRED"
          : "REPLICA_BRANCH_RECOVERY_REQUIRED"
      );
      const current = await getPluginRegistry().open("data.db");
      expect({ id: current.id, epoch: current.changeEpoch }).toEqual(registration);
      expect(readFileSync(file).equals(before)).toBe(true);
      expect(database.getDatabase("data.db")).toBeUndefined();
      expect(existsSync(join(paths.root, "plugin-secrets.sqlite"))).toBe(false);
      const verify = new Database(file, { readonly: true });
      try {
        expect(
          verify
            .prepare("SELECT transaction_id FROM replica_capture_batches WHERE id=?")
            .pluck()
            .get(batch)
        ).toBe("unconfirmed");
        expect(
          verify
            .prepare("SELECT bytes FROM replica_capture_parts WHERE batch_id=?")
            .pluck()
            .get(batch)
        ).toEqual(Buffer.from([1]));
        expect(verify.pragma("integrity_check", { simple: true })).toBe("ok");
        if (material) {
          const sha256 = createHash("sha256").update(before).digest("hex");
          writeFileSync(
            join(paths.root, "summary.json"),
            JSON.stringify(
              {
                action,
                material,
                file,
                bytes: before.length,
                sha256,
                batch: String(batch),
                contents: verify.prepare("SELECT count(*) FROM contents").pluck().get(),
                registrationPreserved: true,
              },
              null,
              2
            )
          );
          console.info(`[closed-guard] ${paths.root}`);
        }
      } finally {
        verify.close();
      }
    } finally {
      paths.handlers.clear();
      await closeLibraryRuntimes();
      if (!material) rmSync(paths.root, { recursive: true, force: true });
    }
  }
);

it.each(["replace", "reconnect", "upload", "upload-lock"])(
  "%s保留尚未建立基线的本机登记意图，不改变原库或登记",
  async action => {
    paths.root = mkdtempSync(join(tmpdir(), "replica-intent-replace-"));
    const file = join(paths.root, "intent.db"),
      raw = new Database(file);
    raw.exec(MAIN_SCHEMA_SQL);
    raw.exec("INSERT INTO library_identity VALUES(1,'intent-source','original',NULL,1)");
    raw.close();
    await registerLibraries(["intent.db"]);
    const { ReplicaRegistrations } = await import("@tau/database-replication/registration");
    const { desktopReplicaRegistrations } =
      await import("../database-replication/registration-storage");
    const { libraryRegistry } = await import("../../services/library-storage/host");
    const saved = new Map<string, string>();
    const registrations = new ReplicaRegistrations({
      read: async key => saved.get(key),
      async compare(key, expected, value) {
        if (saved.get(key) !== expected) return false;
        saved.set(key, value);
        return true;
      },
    });
    const scope = {
      sourceId: "intent-source",
      generation: libraryRegistry.location("intent.db").id,
    };
    const requested = await registrations.request(
      { ...scope, profileHash: "a".repeat(64), schemaRevision: 37, hasReplicaMaterial: false },
      { providerId: "fixture.sync", initialization: "create" }
    );
    const registrationBytes = [...saved],
      originalBytes = readFileSync(file);
    const read = vi
      .spyOn(desktopReplicaRegistrations, "read")
      .mockImplementation(scope => registrations.read(scope));
    const { default: database } = await import("../database");
    try {
      if (action === "upload") await database.init();
      await expect(
        action === "upload"
          ? must(paths.handlers.get("close-database"), "close-database")({}, "intent.db", false)
          : action === "upload-lock"
            ? import("../pi-session-host").then(({ default: sessions }) =>
                sessions.acquireLibraryForSync("intent.db")
              )
            : action === "replace"
              ? database.closeForSync("intent.db", true)
              : database.reconnectForSync("intent.db", "sync_download_reconnect")
      ).rejects.toThrow("REPLICA_BRANCH_RECOVERY_REQUIRED");
      expect(readFileSync(file).equals(originalBytes)).toBe(true);
      expect([...saved]).toEqual(registrationBytes);
      expect(await registrations.read(scope)).toEqual(requested);
      expect(database.getDatabase("intent.db")).toBeUndefined();
    } finally {
      read.mockRestore();
      paths.handlers.clear();
      await closeLibraryRuntimes();
      rmSync(paths.root, { recursive: true, force: true });
    }
  }
);

it(
  "已关库的恢复历史通过正式连接捕获，归档失败原地重试并向新端保全每次操作",
  async () => {
    const pressure = process.env.TAU_CLOSED_HISTORY_STRESS === "1";
    const home = pressure
      ? resolve("../../output/replica-business/closed-history", randomUUID())
      : mkdtempSync(join(tmpdir(), "closed-history-"));
    paths.root = join(home, ".editor");
    mkdirSync(paths.root, { recursive: true });
    const name = "history.db",
      file = join(paths.root, name);
    const previousHome = process.env.TAU_HOME_DIR,
      previousValidation = process.env.TAU_REPLICA_VALIDATION;
    const { startLocalReplicaRelay, LoopbackReplicaProvider } =
      await import("../database-replication/local-relay");
    const relay = await startLocalReplicaRelay({ database: join(home, "relay.db") });
    const { noteValidationTables, noteValidationPolicies, validateNoteConnection } =
      await import("../database-replication/content-validation");
    const { DesktopReplicaHost } = await import("../database-replication/host");
    const { withLocalHistoryStore } = await import("../content-runtime/composition");
    const { LibraryHistory } = await import("../content-runtime/library-history");
    const { prepareContentContract } = await import("@tau/db-schema/content-contracts");
    const { createInitialNodeDocument, NodeTree, readNodeDocument } =
      await import("@tau/collaboration");
    const Y = await import("yjs");
    const targetHost = new DesktopReplicaHost(() => undefined);
    let document: InstanceType<typeof Y.Doc> | undefined, target: Database.Database | undefined;
    let restoreFault: (() => void) | undefined;
    let releaseLease: (() => void) | undefined;
    const snapshots: string[] = [];
    const cacheSnapshots: string[] = [];
    const freezeCache = (label: string) => {
      withLocalHistoryStore(
        store => store.db.prepare("VACUUM INTO ?").run(join(home, label)),
        name
      );
      cacheSnapshots.push(label);
    };
    const freeze = (label: string) => {
      const db = new Database(file, { readonly: true });
      try {
        db.prepare("VACUUM INTO ?").run(join(home, label));
        snapshots.push(label);
      } finally {
        db.close();
      }
    };
    const { default: database } = await import("../database");
    try {
      process.env.TAU_HOME_DIR = home;
      process.env.TAU_REPLICA_VALIDATION = "1";
      writeFileSync(
        join(paths.root, "replica-validation.json"),
        JSON.stringify({
          database: name,
          tables: noteValidationTables,
          profile: "basic-notes",
          source: "closed-history",
          epoch: "epoch",
          actor: "source",
          url: relay.url,
          token: relay.token,
          join: false,
        })
      );
      const original = new Database(file);
      original.exec(MAIN_SCHEMA_SQL);
      original.exec("INSERT INTO library_identity VALUES(1,'closed-history','original',NULL,1)");
      original.close();
      await registerLibraries([name]);
      await database.init();
      const source = await database.openDatabase(name, "normal"),
        connection = database.commandConnection(name);
      const paragraph = await prepareContentContract("closed-history.paragraph", {
        type: "paragraph",
        dataVersion: 1,
        kind: "block",
        isVoid: false,
      });
      const doc = await createInitialNodeDocument(
        { sourceId: "closed-history", documentId: "closed-document", revision: "initial" },
        {
          title: "",
          bannerBg: "",
          bannerPosition: "center",
          content: [
            {
              type: "paragraph",
              collabId: "p",
              tauContract: paragraph.id,
              children: [{ text: "原文" }],
            },
          ],
        },
        { [paragraph.id]: paragraph.contract }
      );
      document = doc;
      source.transaction(() => {
        const id = source
          .prepare(
            "INSERT INTO contents(create_time,update_time,content,count,ref_count)VALUES(1,1,'[]',0,1)"
          )
          .run().lastInsertRowid;
        source
          .prepare(
            "INSERT INTO content_documents(content_id,document_id,format_version,contract_ids,revision)VALUES(?,'closed-document',4,'[]','')"
          )
          .run(id);
        source
          .prepare(
            "INSERT INTO cards(create_time,update_time,tags,content_id,is_top)VALUES(1,1,'[]',?,0)"
          )
          .run(id);
        source
          .prepare("INSERT INTO content_document_states VALUES(?,'','',?)")
          .run(id, Buffer.from(Y.encodeStateAsUpdate(doc)));
      })();
      await database.closeForSync(name);
      expect(database.getDatabase(name)).toBeUndefined();
      freeze("before-recovery.db");
      const before = new Database(file, { readonly: true });
      let oldEvents: { id: string; payload: Buffer }[], checkpoint: Buffer;
      try {
        oldEvents = before
          .prepare("SELECT id,payload FROM replica_events ORDER BY id")
          .all() as typeof oldEvents;
        checkpoint = before.prepare("SELECT checkpoint FROM replica_state").pluck().get() as Buffer;
      } finally {
        before.close();
      }
      const tree = new NodeTree(doc),
        expected: { operation: string; text: string }[] = [];
      let text = "原文";
      const count = pressure ? 64 : 4,
        hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
      withLocalHistoryStore(store => {
        for (let index = 1; index <= count + 1; index++) {
          const prior = Y.encodeStateAsUpdate(doc),
            vector = Y.encodeStateVector(doc);
          if (index <= count) {
            const added = `[${index}]`;
            tree.insertText("p", text.length, added, null);
            text += added;
          } else {
            tree.deleteText("p", 2, text.length - 2, null);
            text = "原文";
          }
          const after = Y.encodeStateAsUpdate(doc),
            operation = `recovered-${index}`;
          store.history.append(JSON.stringify(["closed-history", "closed-document"]), {
            operationId: operation,
            actor: { actorId: "recovered-user", actorName: "恢复编辑" },
            previousRevision: hash(prior),
            revision: hash(after),
            before: () => prior,
            after: () => after,
            update: Y.encodeStateAsUpdate(doc, vector),
            mergeable: false,
          });
          expected.push({ operation, text });
        }
      }, name);
      tree.dispose();
      let cached: unknown;
      withLocalHistoryStore(store => {
        cached = store.db
          .prepare("SELECT * FROM document_history_entries ORDER BY document_id,sequence")
          .all();
      }, name);
      freezeCache("cache-before.db");
      const { acquireDatabaseSyncLock } = await import("@tau/db-schema/sync");
      const { libraryRegistry } = await import("../../services/library-storage/host");
      releaseLease = acquireDatabaseSyncLock(libraryRegistry.databasePath(name));
      const extension = await import("../../utils/sqlite-vec-loader");
      const load = extension.loadSqliteVecExtension;
      const intercepted = vi
        .spyOn(extension, "loadSqliteVecExtension")
        .mockImplementation(connection => {
          load(connection);
          connection.exec(
            "CREATE TEMP TRIGGER fail_closed_archive BEFORE INSERT ON main.content_history_versions WHEN json_extract(NEW.metadata,'$.operationId')='recovered-2' BEGIN SELECT RAISE(ABORT,'closed archive fault');END"
          );
        });
      restoreFault = () => intercepted.mockRestore();
      await expect(database.closeForSync(name)).rejects.toThrow("closed archive fault");
      restoreFault();
      const retained = must(
        database.getDatabase(name),
        "failed archive retains managed connection"
      );
      expect(database.commandConnection(name)).toEqual(connection);
      expect(retained.prepare("SELECT id,payload FROM replica_events ORDER BY id").all()).toEqual(
        oldEvents
      );
      expect(retained.prepare("SELECT count(*) FROM content_history_versions").pluck().get()).toBe(
        0
      );
      withLocalHistoryStore(store => {
        expect(
          store.db
            .prepare("SELECT * FROM document_history_entries ORDER BY document_id,sequence")
            .all()
        ).toEqual(cached);
      }, name);
      freezeCache("cache-failed.db");
      freeze("archive-failed.db");
      retained.exec("DROP TRIGGER fail_closed_archive");
      await database.closeForSync(name);
      releaseLease();
      releaseLease = undefined;
      freeze("archived-source.db");
      const archived = new Database(file, { readonly: true });
      try {
        expect(archived.prepare("SELECT checkpoint FROM replica_state").pluck().get()).toEqual(
          checkpoint
        );
        const events = archived
          .prepare("SELECT id,payload FROM replica_events ORDER BY id")
          .all() as typeof oldEvents;
        for (const event of oldEvents)
          expect(events.find(item => item.id === event.id)?.payload).toEqual(event.payload);
        expect(
          events.some(item =>
            JSON.parse(item.payload.toString("utf8")).mutations.some(
              (mutation: { row: { table: string } }) =>
                mutation.row.table === "content_history_versions"
            )
          )
        ).toBe(true);
        const history = new LibraryHistory(archived);
        for (const item of expected) {
          const sequence = archived
            .prepare(
              "SELECT sequence FROM content_history_versions WHERE json_extract(metadata,'$.operationId')=?"
            )
            .pluck()
            .get(item.operation) as number;
          const replay = history.replay("closed-document", sequence);
          try {
            expect(
              readNodeDocument(replay)
                .content[0].children?.map(node => node.text)
                .join("")
            ).toBe(item.text);
          } finally {
            replay.destroy();
          }
        }
      } finally {
        archived.close();
      }
      await database.openDatabase(name, "normal");
      const status = must(paths.handlers.get("database-replica:status"), "replica status handler");
      await vi.waitFor(
        async () => {
          await database.syncReplicaNow(name, () => undefined);
          expect(status({}, name)).toMatchObject({ phase: "idle" });
        },
        { timeout: 10_000 }
      );
      target = new Database(join(home, "target.db"));
      target.exec(MAIN_SCHEMA_SQL);
      targetHost.register(name, {
        configuration: { source: "closed-history", epoch: "epoch", actor: "target" },
        resourceDirectory: join(home, "target-resources"),
        schemaRevision: 1,
        join: true,
        policies: catalog => noteValidationPolicies(catalog, true),
        validateConnection: db => validateNoteConnection(db, true),
        provider: async () => new LoopbackReplicaProvider(relay.url, relay.token),
      });
      await targetHost.open(name, target, { databaseName: name, connectionId: "target" });
      await targetHost.start(name);
      const receivingHistory = new LibraryHistory(target);
      for (const item of expected) {
        const sequence = target
          .prepare(
            "SELECT sequence FROM content_history_versions WHERE json_extract(metadata,'$.operationId')=?"
          )
          .pluck()
          .get(item.operation) as number;
        const replay = receivingHistory.replay("closed-document", sequence);
        try {
          expect(
            readNodeDocument(replay)
              .content[0].children?.map(node => node.text)
              .join("")
          ).toBe(item.text);
        } finally {
          replay.destroy();
        }
      }
      target.prepare("VACUUM INTO ?").run(join(home, "final-target.db"));
      snapshots.push("final-target.db");
      await database.closeForSync(name);
      freeze("final-source.db");
      freezeCache("cache-final.db");
      writeFileSync(
        join(home, "summary.json"),
        JSON.stringify(
          {
            home,
            expected,
            snapshots,
            cacheSnapshots,
            originalEvents: oldEvents.map(item => ({ id: item.id, sha256: hash(item.payload) })),
          },
          null,
          2
        )
      );
      if (pressure) console.info(`[closed-history] ${home}`);
    } finally {
      restoreFault?.();
      releaseLease?.();
      await targetHost.close(name);
      if (target?.open) target.close();
      if (database.getDatabase(name)?.open) {
        database.getDatabase(name)?.exec("DROP TRIGGER IF EXISTS temp.fail_closed_archive");
        await database.closeForSync(name);
      }
      document?.destroy();
      await relay.close();
      if (previousHome === undefined) delete process.env.TAU_HOME_DIR;
      else process.env.TAU_HOME_DIR = previousHome;
      if (previousValidation === undefined) delete process.env.TAU_REPLICA_VALIDATION;
      else process.env.TAU_REPLICA_VALIDATION = previousValidation;
      database.databases.clear();
      database.windowToDatabase.clear();
      paths.handlers.clear();
      await closeLibraryRuntimes();
      if (!pressure) rmSync(home, { recursive: true, force: true });
    }
  },
  process.env.TAU_CLOSED_HISTORY_STRESS === "1" ? 120_000 : 30_000
);

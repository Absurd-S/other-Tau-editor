// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import type DatabaseType from "better-sqlite3";
import { createUnavailableResource } from "@tau/db-schema/replication";
import type { ReplicaResourceFiles } from "../../main/modules/database-replication/resource-files";
const host = vi.hoisted(() => ({
  directory: "",
  databases: new Map<string, DatabaseType.Database>(),
  resources: new Map<string, ReplicaResourceFiles>(),
}));
vi.mock("electron", () => ({
  app: { getPath: () => host.directory },
  BrowserWindow: { getAllWindows: () => [], fromWebContents: () => ({ id: 1 }) },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
}));
vi.mock("../../main/modules/database", () => ({
  default: {
    databases: host.databases,
    getDatabase: (name: string) => host.databases.get(name),
    replicaResourceContext: (name: string) => {
      const db = host.databases.get(name);
      if (!db) throw new Error("resource database missing");
      return { directory: dirname(db.name), home: dirname(host.directory), locationId: name };
    },
    replicaIncludes: (name: string, table: string) =>
      host.databases.has(name) &&
      ["resource_blobs", "content_document_states", "content_history_resources"].includes(table),
    importReplicaResource: (name: string, path: string, check: () => void) => {
      const files = host.resources.get(name);
      if (!files) throw new Error("missing resource service");
      return files.importFile(path, check);
    },
    resolveReplicaResource: (name: string, reference: string, check: () => void) => {
      const files = host.resources.get(name);
      if (!files) throw new Error("missing resource service");
      return files.resolve(reference, check);
    },
  },
}));
vi.mock("../../main/utils/PathUtil", () => ({ default: { getAppDir: () => host.directory } }));
vi.mock("../../main/modules/video-note-index-queue");
import Database from "better-sqlite3";
import type { IpcMainInvokeEvent, ipcMain } from "electron";
import * as Y from "yjs";
import { dirname, join, resolve } from "node:path";
import { mkdtempSync, rmSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomUUID, createHash } from "node:crypto";
import {
  NodeTree,
  readNodeDocument,
  readDocumentIdentity,
  type DocumentHistoryEntry,
  type DocumentHistoryPreview,
  type DocumentHistoryAction,
} from "@tau/collaboration";
import { canonicalJson, resourceReferenceId } from "@tau/db-schema/replication";
import { localContentCommands } from "@/commands/contracts/collaboration";
import { contentResourceFixture } from "./content-resource-fixture";
import { registerContentIpc } from "../../main/modules/content-runtime/ipc";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { mobileContentReplicaProjection } from "../../../../mobile/src/services/replica-content-projection";
import { originalCaptureOptions } from "../../../../mobile/src/services/replica-worker/upgrade";
import { prepareDriverReplicaJoin } from "@tau/database-replication/bootstrap-driver";
import { createTestDocument } from "@tau/collaboration/src/testing/node-document";
import {
  mainReplicaCaptureTables,
  mainReplicaStoreOptions,
} from "@tau/database-replication/main/storage";
import { observeReplicaHistoryGc } from "@tau/database-replication/main/history-gc";
import { ReplicaStore } from "@tau/database-replication/store";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { desktopReplicaCodecs } from "../../main/modules/database-replication/codecs";
import { contentReplicaProjection } from "../../main/modules/database-replication/content-projection";
import { ensureMainSchema } from "../../main/modules/main-schema";
import {
  noteValidationPolicies,
  validateNoteConnection,
} from "../../main/modules/database-replication/content-validation";
import { ContentDocumentTable } from "../../main/modules/tables/content-document";
import {
  desktopCacheHistoryVersions,
  readContentCacheHistoryRoots,
} from "@tau/database-replication/main/content-cache-roots";
import { SqliteNodeSessionJournal } from "../../main/modules/content-runtime/sqlite-node-session-journal";
import { HistoryResourceSets } from "../../main/modules/content-runtime/history-resources";
import { tmpdir } from "node:os";
import { DesktopReplicaHost } from "../../main/modules/database-replication/host";
import { CollaborationLocalStore } from "../../main/modules/collaboration/local-store";
import {
  captureLibraryHistory,
  historyCachePrefix,
  LibraryHistory,
} from "../../main/modules/content-runtime/library-history";
import historyPolicy from "@tau/db-schema/document-history-policy.json";
import { compressHistoryPayload } from "../../main/modules/history-payload";
import {
  retainDocumentHistory,
  retainLibraryHistory,
} from "../../main/modules/content-runtime/history-retention";
import { localContentHistoryId } from "../../main/modules/collaboration/session-identity";
import type { RuntimeSession } from "../../main/modules/collaboration/types";
import CardTable from "../../main/modules/tables/card";
import {
  LoopbackReplicaProvider,
  startLocalReplicaRelay,
} from "../../main/modules/database-replication/local-relay";
import type { ReplicaObjectProvider } from "@tau/database-replication/transport";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  host.databases.clear();
  host.resources.clear();
  vi.restoreAllMocks();
});
const { peer, create, documentId, localContent, hash } = contentResourceFixture(
  host,
  cleanup,
  true
);
it.each(["换端立即超限", "换端后继续写入超限", "核验后缓存变化", "核验后正文追加"])(
  "%s时保留独立回放起点，已封口的前序仍可回放",
  async scenario => {
    const db = new Database(":memory:");
    const path = mkdtempSync(join(tmpdir(), "replica-history-budget-"));
    const first = new CollaborationLocalStore(join(path, "first"));
    const next = new CollaborationLocalStore(join(path, "next"));
    ensureMainSchema(db);
    validateNoteConnection(db, false);
    const scope = JSON.stringify([
      db.prepare("SELECT source_id FROM library_identity").pluck().get(),
      "doc",
    ]);
    db.exec(`INSERT INTO contents(id,create_time,update_time) VALUES(42,10,20);
      INSERT INTO content_documents(content_id,document_id,format_version,contract_ids,revision) VALUES(42,'doc',4,'[]','rev')`);
    const doc = await createTestDocument(
      {
        title: "",
        bannerBg: "",
        bannerPosition: "center",
        content: [{ type: "paragraph", collabId: "p", children: [{ text: "正文" }] }],
      },
      { documentId: "doc", baselineId: "initial", epoch: 0 }
    );
    const tree = new NodeTree(doc);
    const append = (cache: CollaborationLocalStore, operationId: string, value: string) => {
      const before = Y.encodeStateAsUpdate(doc),
        vector = Y.encodeStateVector(doc);
      tree.insertText("p", 2, value, null);
      const after = Y.encodeStateAsUpdate(doc);
      cache.history.append(scope, {
        operationId,
        actor: { actorId: "user", actorName: "user" },
        previousRevision: hash(before),
        revision: hash(after),
        before: () => before,
        after: () => after,
        update: Y.encodeStateAsUpdate(doc, vector),
      });
      db.prepare("INSERT OR REPLACE INTO content_document_states VALUES(42,'rev',?,?)").run(
        hash(after),
        after
      );
      const archive = () =>
        captureLibraryHistory(db, cache, "doc", false, undefined, {
          contentId: 42,
          stateHash: hash(Y.encodeStateAsUpdate(doc)),
          cachePrefix: historyCachePrefix(cache.db, "cache", scope),
        });
      const result = archive();
      if (scenario === "核验后正文追加" && cache === next) {
        expect(result.pending).toBe(true);
        expect(
          db
            .prepare("SELECT state_hash FROM content_document_history_receipts WHERE content_id=42")
            .pluck()
            .get()
        ).toBe(hash(before));
        expect(
          db
            .prepare(
              "SELECT version_key FROM content_history_versions WHERE version_key IN ('op:late','op:next')"
            )
            .all()
        ).toEqual([]);
        expect(cache.history.head(scope)?.revision).toBe(hash(Y.encodeStateAsUpdate(doc)));
        const latest = Y.encodeStateAsUpdate(doc);
        db.prepare(
          "UPDATE content_document_states SET state_hash=?,state=? WHERE content_id=42"
        ).run(hash(latest), latest);
        expect(archive().pending).toBe(false);
        expect(
          db
            .prepare("SELECT state_hash FROM content_document_history_receipts WHERE content_id=42")
            .pluck()
            .get()
        ).toBe(hash(latest));
      }
      expect(new HistoryResourceSets(db).prepare("doc")).toBe(true);
      return hash(after);
    };
    try {
      const half = "a".repeat(Math.ceil(historyPolicy.checkpointReplayBytes / 2));
      const original = append(first, "first", half);
      const payload = db
        .prepare("SELECT state FROM content_history_versions WHERE version_key='op:first'")
        .pluck()
        .get() as Buffer;
      const compressed = await compressHistoryPayload(payload);
      if (!compressed) throw new Error("前驱未压缩");
      db.prepare(
        "UPDATE content_history_versions SET payload_codec='gzip-v1',state=? WHERE version_key='op:first'"
      ).run(compressed);
      if (scenario === "核验后缓存变化" || scenario === "核验后正文追加") {
        next.db
          .prepare("INSERT INTO sessions(id,metadata,state,state_hash) VALUES('cache','{}',?,?)")
          .run(Y.encodeStateAsUpdate(doc), original);
        const verify = HistoryResourceSets.prototype.verify;
        vi.spyOn(HistoryResourceSets.prototype, "verify").mockImplementationOnce(function (
          this: HistoryResourceSets,
          ...args
        ) {
          const result = verify.apply(this, args);
          // 另一条连接在核验完成后提交，若仍持有两库写锁，这里会被阻塞。
          next.db.pragma("busy_timeout=0");
          if (scenario === "核验后正文追加") {
            const before = Y.encodeStateAsUpdate(doc),
              vector = Y.encodeStateVector(doc);
            tree.insertText("p", 2, "迟到", null);
            const after = Y.encodeStateAsUpdate(doc),
              update = Y.encodeStateAsUpdate(doc, vector);
            new SqliteNodeSessionJournal(next).commitUpdate(
              "cache",
              update,
              () => undefined,
              undefined,
              {
                documentId: scope,
                write: {
                  operationId: "late",
                  actor: { actorId: "peer", actorName: "peer" },
                  previousRevision: hash(before),
                  revision: hash(after),
                  before: () => before,
                  after: () => after,
                  update,
                  mergeable: false,
                },
              }
            );
            return result;
          }
          next.db
            .prepare(
              "UPDATE document_history_entries SET metadata=json_set(metadata,'$.sealed',json('true')) WHERE document_id=? AND sequence=1"
            )
            .run(scope);
          return result;
        });
      }
      const second = append(next, "next", scenario === "换端立即超限" ? half : "b");
      const history = new LibraryHistory(db);
      const version = (key: string) => {
        const entry = history.list("doc").find(row => row.operationId === key);
        if (!entry) throw new Error("归档缺失 " + key);
        return entry.sequence;
      };
      const previous = history.entry("doc", history.previousSequence("doc", version("next")));
      if (scenario === "换端后继续写入超限") {
        expect(previous.operationId).toBe("first");
        append(next, "continued", half);
        expect(
          db
            .prepare(
              "SELECT checkpoint FROM content_history_versions WHERE version_key='op:continued'"
            )
            .pluck()
            .get()
        ).toBe(1);
      } else expect(previous.kind).toBe("baseline");
      for (const [operation, expected] of [
        ["first", original],
        ["next", second],
        ["continued", hash(Y.encodeStateAsUpdate(doc))],
      ]) {
        if (operation === "continued" && scenario !== "换端后继续写入超限") continue;
        const replay = history.replay("doc", version(operation));
        try {
          expect(hash(Y.encodeStateAsUpdate(replay))).toBe(expected);
        } finally {
          replay.destroy();
        }
      }
    } finally {
      tree.dispose();
      doc.destroy();
      first.db.close();
      next.db.close();
      db.close();
      rmSync(path, { recursive: true, force: true });
    }
  }
);

it("换设备后从已证明的同一正文继续删除，前后版本独立可回放且重复准备不改写历史", async () => {
  const db = new Database(":memory:");
  const path = mkdtempSync(join(tmpdir(), "replica-history-"));
  ensureMainSchema(db);
  validateNoteConnection(db, false);
  const source = db.prepare("SELECT source_id FROM library_identity").pluck().get();
  const scope = JSON.stringify([source, "doc"]);
  db.exec(`INSERT INTO contents(id,create_time,update_time) VALUES(42,10,20);
    INSERT INTO content_documents(content_id,document_id,format_version,contract_ids,revision) VALUES(42,'doc',4,'[]','rev')`);
  const doc = await createTestDocument(
    {
      title: "",
      bannerBg: "",
      bannerPosition: "center",
      content: [{ type: "paragraph", collabId: "p", children: [{ text: "正文" }] }],
    },
    { documentId: "doc", baselineId: "initial", epoch: 0 }
  );
  const tree = new NodeTree(doc);
  try {
    for (const actor of ["phone", "desktop"]) {
      const cache = new CollaborationLocalStore(join(path, actor));
      try {
        const before = Y.encodeStateAsUpdate(doc),
          vector = Y.encodeStateVector(doc);
        if (actor === "phone") tree.insertText("p", 2, "55", null);
        else tree.deleteText("p", 2, 2, null);
        const after = Y.encodeStateAsUpdate(doc);
        cache.history.append(scope, {
          operationId: actor,
          actor: { actorId: actor, actorName: actor },
          previousRevision: hash(before),
          revision: hash(after),
          before: () => before,
          after: () => after,
          update: Y.encodeStateAsUpdate(doc, vector),
        });
        db.prepare("INSERT OR REPLACE INTO content_document_states VALUES(42,'rev',?,?)").run(
          hash(after),
          after
        );
        const archive = () =>
          captureLibraryHistory(db, cache, "doc", false, undefined, {
            contentId: 42,
            stateHash: hash(after),
          });
        archive();
        expect(new HistoryResourceSets(db).prepare("doc")).toBe(true);
        const original = db
          .prepare("SELECT id,previous_id,state FROM content_history_versions ORDER BY id")
          .all();
        archive();
        expect(
          db.prepare("SELECT id,previous_id,state FROM content_history_versions ORDER BY id").all()
        ).toEqual(original);
        if (actor === "desktop") {
          const roots = () =>
            readContentCacheHistoryRoots(cache.db, db, desktopCacheHistoryVersions(cache.db), {
              complete: true,
            });
          expect(roots()).toEqual({ complete: true, identities: [] });
          // 缓存起点或实际前序的证明发生变化时，不能沿用之前的覆盖判断。
          db.exec("SAVEPOINT damage");
          try {
            db.exec(
              "INSERT INTO content_history_retirements(version_id,document_id,version_key) SELECT id,document_id,version_key FROM content_history_versions WHERE version_key='op:phone'"
            );
            expect(roots()).toEqual({ complete: true, identities: [] });
            db.prepare(
              "UPDATE content_history_resources SET data=json_set(data,'$.stateHash',?) WHERE version_id=(SELECT previous_id FROM content_history_versions WHERE version_key='op:desktop')"
            ).run(hash(after));
            expect(roots().identities).toContain(JSON.stringify(["doc", "op:phone"]));
          } finally {
            db.exec("ROLLBACK TO damage; RELEASE damage");
          }
        }
      } finally {
        cache.db.close();
      }
    }
    const history = new LibraryHistory(db);
    const last = history.list("doc").find(entry => entry.operationId === "desktop");
    if (!last) throw new Error("桌面编辑未归档");
    const prior = history.previousSequence("doc", last.sequence);
    expect(history.entry("doc", prior).operationId).toBe("phone");
    for (const [sequence, expected] of [
      [prior, "正文55"],
      [last.sequence, "正文"],
    ] as const) {
      const replay = history.replay("doc", sequence);
      try {
        expect(
          readNodeDocument(replay)
            .content[0].children?.map(child => child.text)
            .join("")
        ).toBe(expected);
      } finally {
        replay.destroy();
      }
    }
  } finally {
    tree.dispose();
    doc.destroy();
    db.close();
    rmSync(path, { recursive: true, force: true });
  }
});

it.each(["stable", "legacy", "mixed", "closed", "unverified", "recovery"])(
  "首次启用在基线提交前拒绝只有回执的旧身份并保留本机写入（%s）",
  async kind => {
    // 旧版允许只有本机回执的正文提交基线，随后在开库投影失败。
    const db = new Database(":memory:");
    ensureMainSchema(db);
    validateNoteConnection(db, false);
    const policies = noteValidationPolicies(readReplicationCatalog(db), true, true);
    const doc = await createTestDocument(
      {
        title: "",
        bannerBg: "",
        bannerPosition: "center",
        content: [{ type: "paragraph", collabId: "p", children: [{ text: "配对前的正文" }] }],
      },
      {
        documentId: kind === "stable" ? "card-body" : `local:${"a".repeat(64)}`,
        baselineId: "initial",
        epoch: 0,
      }
    );
    db.exec(`INSERT INTO contents(id,create_time,update_time) VALUES(42,10,20);
    INSERT INTO articles(title,create_time,update_time,content_id) VALUES('',10,20,42); DELETE FROM content_document_intents;
    INSERT INTO content_documents(content_id,document_id,format_version,contract_ids,revision) VALUES(42,'card-body',4,'[]','rev')`);
    const archived = Buffer.from(Y.encodeStateAsUpdate(doc));
    doc.destroy();
    const digest = hash(archived);
    db.prepare("INSERT INTO content_document_states VALUES(42,'rev',?,?)").run(digest, archived);
    db.prepare("INSERT INTO content_document_history_receipts VALUES(42,?)").run(digest);
    const source = String(db.prepare("SELECT source_id FROM library_identity").pluck().get());
    const configuration = { source, actor: "owner", epoch: "initial" };
    const repair = (connection: Database.Database) => {
      const directory = mkdtempSync(join(tmpdir(), "replica-history-"));
      const cache = new CollaborationLocalStore(directory);
      try {
        const entry = {
          sequence: 0,
          operationId: "baseline:0",
          time: 1,
          actorId: "",
          actorName: "",
          kind: "baseline" as const,
        };
        if (kind === "closed") {
          connection
            .prepare("INSERT INTO document_history_entries VALUES('card-body',0,?,?,0,?,?)")
            .run(entry.operationId, digest, archived.byteLength, JSON.stringify(entry));
          connection
            .prepare("INSERT INTO document_history_payloads VALUES('card-body',0,0,?)")
            .run(archived);
        } else {
          cache.history.importVersion(JSON.stringify([source, "card-body"]), {
            entry,
            revision: digest,
            checkpoint: 0,
            storage: [archived.toString("base64")],
          });
        }
        captureLibraryHistory(connection, cache, "card-body", false, undefined, {
          contentId: 42,
          stateHash: digest,
          legacyBaseline: archived,
        });
        if (kind === "legacy") {
          // 启用在归档提交后中断，后台清理必须独立识别尚未生成资源清单的缓存来源。
          connection.exec(`INSERT INTO content_history_versions(id,document_id,version_key,checkpoint,metadata,state,retired)
            VALUES(json_array('card-body','previous'),'card-body','previous',1,'{"kind":"baseline","time":0}',NULL,1)`);
          retainDocumentHistory(connection, "card-body");
        }
        new HistoryResourceSets(connection).prepare("card-body");
      } finally {
        cache.db.close();
        rmSync(directory, { recursive: true, force: true });
      }
    };
    if (kind === "legacy") repair(db);
    if (kind === "mixed" || kind === "closed") {
      // 旧会话已退役时，另一会话的独立原始快照仍是当前正文唯一的身份证明。
      db.exec(`INSERT INTO content_history_versions(id,document_id,version_key,checkpoint,metadata,state,retired)
        VALUES(json_array('card-body','old'),'card-body','old',1,'{"kind":"baseline","time":0}',NULL,1)`);
      repair(db);
      const version = db
        .prepare("SELECT id FROM content_history_versions WHERE state IS NOT NULL")
        .pluck()
        .get() as string;
      const compressed = await compressHistoryPayload(archived);
      if (!compressed) throw new Error("缺少压缩历史样本");
      db.prepare(
        "UPDATE content_history_versions SET payload_codec='gzip-v1',state=? WHERE id=?"
      ).run(compressed, version);
      if (kind === "mixed") repair(db);
      expect(new HistoryResourceSets(db).verify(version).stateHash).toBe(digest);
    }
    if (kind === "recovery") {
      const old = await ReplicaStore.open(
        new ReplicaDriver({}, db),
        configuration,
        policies,
        undefined,
        undefined,
        desktopReplicaCodecs
      );
      old.close({ keepDatabase: true });
      const desktop = new DesktopReplicaHost(() => undefined);
      cleanup.push(() => desktop.close("library"));
      desktop.register("library", {
        configuration,
        policies: () => policies,
        join: false,
        schemaRevision: 1,
        resourceDirectory: join(tmpdir(), randomUUID()),
        validateConnection: () => undefined,
        storeOptions: { initialization: "resume" },
        repairContent: async connection => repair(connection),
        provider: async () => {
          throw new Error("offline");
        },
      });
      const ordinary = await desktop.open(
        "library",
        db,
        { databaseName: "library", connectionId: "local" },
        { allowLocalAfterRollback: true }
      );
      expect(desktop.status("library").error).toContain("REPLICA_CONTENT_LEGACY_PROOF_MISSING");
      ordinary.prepare("UPDATE articles SET update_time=99 WHERE content_id=42").run();
      const event = ordinary.prepare("SELECT event_id FROM replica_outbox").pluck().get();
      expect(typeof event).toBe("string");
      await desktop.retryActivation("library");
      expect(desktop.status("library").phase).toBe("stopped");
      expect(
        ordinary.prepare("SELECT update_time FROM articles WHERE content_id=42").pluck().get()
      ).toBe(99);
      expect(
        ordinary.prepare("SELECT event_id FROM replica_outbox WHERE event_id=?").pluck().get(event)
      ).toBe(event);
      return;
    }
    const opening = ReplicaStore.open(
      new ReplicaDriver({}, db),
      { source, actor: "owner", epoch: "initial" },
      policies,
      undefined,
      undefined,
      desktopReplicaCodecs,
      {
        ...mainReplicaStoreOptions(policies, { content: contentReplicaProjection }),
        initialization: "create",
      }
    );
    if (kind === "unverified") {
      await expect(opening).rejects.toThrow("REPLICA_CONTENT_LEGACY_PROOF_MISSING");
      expect(db.prepare("SELECT 1 FROM replica_state").get()).toBeUndefined();
      db.prepare("UPDATE articles SET title='edited' WHERE content_id=42").run();
      expect(db.prepare("SELECT title FROM articles WHERE content_id=42").pluck().get()).toBe(
        "edited"
      );
      db.close();
      return;
    }
    const owner = await opening;
    cleanup.push(() => owner.close());
    await owner.prepareOpening(async () => undefined);
    if (kind === "mixed") {
      const proof = db
        .prepare(
          "SELECT version_id FROM content_history_resources WHERE json_extract(data,'$.stateHash')=?"
        )
        .pluck()
        .get(digest);
      const observation = observeReplicaHistoryGc(owner, 1, { complete: true, versions: [] });
      expect(observation.roots).toContain(proof);
    }
    if (kind === "legacy") {
      const edited = new Y.Doc({ gc: false });
      Y.applyUpdate(edited, archived);
      edited.getMap("meta").set("title", "本机改动");
      const next = Buffer.from(Y.encodeStateAsUpdate(edited));
      edited.destroy();
      owner.write(connection => {
        connection
          .prepare("UPDATE content_document_states SET state=?,state_hash=? WHERE content_id=42")
          .run(next, hash(next));
      });
      expect(
        db
          .prepare("SELECT state_hash FROM content_document_states WHERE content_id=42")
          .pluck()
          .get()
      ).toBe(hash(next));
      expect(
        db
          .prepare(
            "SELECT actor,sequence FROM replica_events JOIN replica_outbox ON id=event_id JOIN replica_publication_pending USING(event_id)"
          )
          .all()
      ).toEqual([{ actor: "owner", sequence: 1n }]);
      expect(owner.frames()).toEqual([]);
    }
    expect(owner.profile.hash).toBe(
      db.prepare("SELECT profile_hash FROM replica_state").pluck().get()
    );
  }
);

it("移动升级确认旧捕获时，未就绪正文和后续关联修改都留在原发件队列", async () => {
  // Android 升级曾因旧队列缺少正文发布策略而无法启动。
  const db = new Database(":memory:");
  ensureMainSchema(db);
  const policies = noteValidationPolicies(readReplicationCatalog(db), true, true);
  const configuration = {
    source: String(db.prepare("SELECT source_id FROM library_identity").pluck().get()),
    actor: "phone",
    epoch: "initial",
  };
  const native = new ReplicaDriver({}, db);
  const owner = await ReplicaStore.open(
    native,
    configuration,
    policies,
    undefined,
    undefined,
    desktopReplicaCodecs,
    mainReplicaStoreOptions(policies, { content: contentReplicaProjection })
  );
  cleanup.push(() => owner.close());
  owner.write(connection =>
    connection.exec(`
    INSERT INTO contents(id,create_time,update_time) VALUES(42,10,20);
    INSERT INTO articles(title,create_time,update_time,content_id) VALUES('',10,20,42);
  `)
  );
  expect(owner.flushPublications().waiting).toEqual(["phone#1"]);

  const runtime = await WasmReplicaRuntime.create();
  cleanup.push(() => runtime.closePlanningFiles());
  const candidate = runtime.open(db.serialize());
  cleanup.push(() => candidate.close());
  const options = originalCaptureOptions(owner.profile, []);
  const resumed = await ReplicaStore.open(
    candidate,
    configuration,
    options.policies,
    undefined,
    undefined,
    options.codecs,
    options.storeOptions
  );
  cleanup.push(() => resumed.close({ keepDatabase: true }));
  native.start(["articles"]);
  try {
    db.exec("UPDATE articles SET update_time=99 WHERE content_id=42");
    resumed.applyCaptured(native.take());
  } finally {
    native.stop();
  }
  expect(resumed.flushPublications().waiting).toEqual(["phone#1", "phone#2"]);
  expect(resumed.frames()).toEqual([]);
});

const proofCases = [
  "stable",
  "legacy",
  "unverified",
  "mobile-only",
  "concurrent",
  "unproven-delete",
  "missing-branch",
];
it.each(proofCases)(
  "配对提交时还原卡片正文，旧会话须有同一正文的完整历史证明（%s）",
  async kind => {
    // 曾只安装正文的协同状态，卡片列表为空且编辑器因 revision 为空拒绝打开。
    const db = new Database(":memory:");
    ensureMainSchema(db);
    validateNoteConnection(db, false);
    const policies = noteValidationPolicies(readReplicationCatalog(db), true, true);
    const doc = await createTestDocument(
      {
        title: "",
        bannerBg: "",
        bannerPosition: "center",
        content: [{ type: "paragraph", collabId: "p", children: [{ text: "配对前的正文" }] }],
      },
      {
        documentId: kind === "stable" ? "card-body" : `local:${"a".repeat(64)}`,
        baselineId: "initial",
        epoch: 0,
      }
    );
    db.exec(`INSERT INTO contents(id,create_time,update_time) VALUES(42,10,20);
    INSERT INTO cards(create_time,update_time,content_id) VALUES(10,20,42);
    INSERT INTO content_documents(content_id,document_id,format_version,contract_ids,revision) VALUES(42,'card-body',4,'[]','')`);
    const archived = Buffer.from(Y.encodeStateAsUpdate(doc));
    const key = "base:" + hash(archived);
    const version = JSON.stringify(["card-body", key]);
    db.prepare(`INSERT INTO content_history_versions(id,document_id,version_key,checkpoint,metadata,state)
    VALUES(?,'card-body',?,1,'{"kind":"baseline"}',?)`).run(version, key, archived);
    new HistoryResourceSets(db).prepareVersion(version);
    if (kind === "unverified") doc.getMap("meta").set("documentId", `local:${"b".repeat(64)}`);
    let mobileBase: string | undefined;
    if (["mobile-only", "concurrent", "unproven-delete", "missing-branch"].includes(kind)) {
      const source = db.prepare("SELECT source_id FROM library_identity").pluck().get();
      const mobileKey =
        "observed-mobile-base:" +
        JSON.stringify([JSON.stringify([source, "card-body"]), "initial", '{"kind":"baseline"}']);
      mobileBase = JSON.stringify(["card-body", mobileKey]);
      db.prepare(`INSERT INTO content_history_versions(id,document_id,version_key,checkpoint,metadata,state)
        VALUES(?,'card-body',?,1,'{"kind":"baseline"}',?)`).run(mobileBase, mobileKey, archived);
      new HistoryResourceSets(db).prepareVersion(mobileBase);
    }
    if (mobileBase && kind !== "mobile-only") {
      // 两条真实编辑各有清单，合并状态没有独立历史条目。
      const vector = Y.encodeStateVector(doc);
      for (const title of ["左", "右"]) {
        const branch = new Y.Doc({ gc: false });
        Y.applyUpdate(branch, archived);
        const tree = new NodeTree(branch);
        tree.insertText("p", 1, title, null);
        const delta = Y.encodeStateAsUpdate(branch, vector);
        tree.dispose();
        branch.destroy();
        Y.applyUpdate(doc, delta);
        if (kind === "missing-branch" && title === "右") continue;
        const key = "op:" + title;
        const id = JSON.stringify(["card-body", key]);
        db.prepare(`INSERT INTO content_history_versions(id,document_id,version_key,previous_id,checkpoint,metadata,state)
          VALUES(?,'card-body',?,?,0,'{"kind":"edit","sealed":true}',?)`).run(
          id,
          key,
          title === "右" ? mobileBase : version,
          delta
        );
        new HistoryResourceSets(db).prepareVersion(id);
      }
      if (kind === "unproven-delete") {
        const tree = new NodeTree(doc);
        const before = Y.encodeStateVector(doc);
        tree.deleteText("p", 0, 1, null);
        tree.dispose();
        expect(Y.encodeStateVector(doc)).toEqual(before);
      }
    }
    db.prepare("INSERT INTO content_document_states VALUES(42,'','',?)").run(
      Buffer.from(Y.encodeStateAsUpdate(doc))
    );
    const expected = readNodeDocument(doc).content;
    const contracts = doc.getMap("node-tree:contracts").toJSON();
    doc.destroy();
    const source = String(db.prepare("SELECT source_id FROM library_identity").pluck().get());
    const owner = await ReplicaStore.open(
      new ReplicaDriver({}, db),
      { source, actor: "owner", epoch: "initial" },
      policies,
      undefined,
      undefined,
      desktopReplicaCodecs
    );
    cleanup.push(() => owner.close());
    if (kind === "mobile-only") {
      // 旧移动键没有 previous_id 指向旁证，移除旁证自己的清单也不能使其逃过复核。
      expect(() =>
        owner.write(tx => {
          tx.prepare("DELETE FROM content_history_resources WHERE version_id=?").run(version);
          tx.prepare("DELETE FROM content_history_versions WHERE id=?").run(version);
        })
      ).toThrow(/基线/);
      expect(
        db.prepare("SELECT state FROM content_history_versions WHERE id=?").pluck().get(version)
      ).toEqual(archived);
    }
    const target = new Database(":memory:");
    ensureMainSchema(target);
    try {
      const mobile = ["legacy", "concurrent", "unproven-delete"].includes(kind)
        ? await WasmReplicaRuntime.create()
        : undefined;
      const pairing = prepareDriverReplicaJoin(
        new ReplicaDriver({}, target),
        {
          policies,
          codecs: desktopReplicaCodecs,
          configuration: {
            sourceId: source,
            actor: "guest",
            epoch: "initial",
            generation: "guest",
            profileHash: owner.profile.hash,
            tables: mainReplicaCaptureTables(policies),
          },
          storeOptions: mainReplicaStoreOptions(policies, {
            content: mobile ? mobileContentReplicaProjection : contentReplicaProjection,
          }),
        },
        {
          check: () => undefined,
          beforeCommit: async () => undefined,
          checkpoint: async () => owner.checkpointSource(),
          createDriver: async image =>
            mobile ? mobile.open(image) : new ReplicaDriver({}, Buffer.from(image)),
        }
      );
      if (["unverified", "unproven-delete", "missing-branch"].includes(kind)) {
        await expect(pairing).rejects.toThrow("稳定身份不匹配");
        expect(target.prepare("SELECT 1 FROM cards").get()).toBeUndefined();
        expect(target.prepare("SELECT 1 FROM replica_state").get()).toBeUndefined();
        return;
      }
      await pairing;
      const id = Number(target.prepare("SELECT content_id FROM cards").pluck().get());
      target.defaultSafeIntegers(false);
      const result = ContentDocumentTable.read(target, id);
      expect(result?.documentId).toBe("card-body");
      expect(result?.content).toEqual(expected);
      expect(result?.contracts).toEqual(contracts);
      expect(result?.revision).toEqual(
        target
          .prepare("SELECT projection_revision FROM content_document_states WHERE content_id=?")
          .pluck()
          .get(id)
      );
      expect(result?.revision).not.toBe("");
    } finally {
      target.close();
    }
  }
);

type Peer = Awaited<ReturnType<typeof peer>>;
function history(side: Peer, session: RuntimeSession) {
  const registered = vi.fn<typeof ipcMain.handle>();
  registerContentIpc(
    {
      nodeUpdates: side.runtime.contentUpdates(),
      store: side.cache,
      assets: side.runtime.assets,
      contentState: side.runtime.contentState,
      views: side.runtime.views,
      requireSession: side.runtime.requireSession.bind(side.runtime),
      findSession: side.runtime.findSession.bind(side.runtime),
      databaseForEvent: () => ({ db: side.db, name: side.name }),
      changed: side.runtime.changed.bind(side.runtime),
      removeView: vi.fn(),
      acknowledgeFreeze: vi.fn(),
      presenceSnapshot: vi.fn(),
      user: () => ({ id: "local", nickname: "本机" }),
    },
    localContentCommands,
    registered
  );
  const handlers = new Map(registered.mock.calls);
  const request = async <T>(name: string, ...args: unknown[]): Promise<T> => {
    host.directory = side.directory;
    const handler = handlers.get("local-content:history-" + name);
    if (!handler) throw new Error("history handler missing");
    return handler({ sender: {} } as IpcMainInvokeEvent, session.info.id, ...args) as Promise<T>;
  };
  return {
    list: () => request<DocumentHistoryEntry[]>("list"),
    preview: (sequence: number) => request<DocumentHistoryPreview>("preview", sequence),
    apply: (action: DocumentHistoryAction) => request<void>("apply", action),
  };
}
const text = (doc: Y.Doc) =>
  String(
    readNodeDocument(doc)
      .content[1]?.children?.map(node => String(node.text ?? ""))
      .join("")
  );
function candidate(session: RuntimeSession, file?: string, mark = "") {
  const doc = new Y.Doc({ gc: false });
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(session.doc));
  const tree = new NodeTree(doc);
  try {
    const value = readNodeDocument(doc);
    if (file !== undefined)
      tree.setProperties(String(value.content[0]?.collabId), { url: file }, "user");
    if (mark) tree.insertText(String(value.content[1]?.collabId), 0, mark, "user");
    return Y.encodeStateAsUpdate(doc);
  } finally {
    tree.dispose();
    doc.destroy();
  }
}
async function edit(side: Peer, session: RuntimeSession, file?: string, mark = "") {
  host.directory = side.directory;
  await side.runtime.acceptUpdates(session, candidate(session, file, mark), () => undefined);
}
async function prepared(side: Peer, contentId: number) {
  host.directory = side.directory;
  const result = await side.runtime.prepareContent({ db: side.db, name: side.name }, contentId);
  expect(result).toMatchObject({ status: "prepared", pending: false });
}
const versionId = (side: Peer, document: string, sequence: number) =>
  JSON.stringify([document, new LibraryHistory(side.db).versionKey(document, sequence)]);
function archiveBytes(side: Peer) {
  return side.db
    .prepare(
      "SELECT id,checkpoint,metadata,state,retired FROM content_history_versions ORDER BY id"
    )
    .all();
}

it("同路径附件覆盖后各历史版本仍读到当时字节，迟到文件不阻塞正文且恢复沿原基线合并", async () => {
  const path = resolve("../../output/replica-business/history-resource-runtime", randomUUID());
  mkdirSync(path, { recursive: true });
  const relay = await startLocalReplicaRelay({ database: join(path, "relay.db") });
  cleanup.push(() => relay.close());
  const provider = new LoopbackReplicaProvider(relay.url, relay.token),
    left = await peer(path, "left", provider),
    checkpoint = left.store.checkpoint();
  let delayed = true;
  const receiver: ReplicaObjectProvider = {
    get: name =>
      name.includes("/resources/chunks/") && delayed
        ? Promise.resolve(undefined)
        : provider.get(name),
    putImmutable: provider.putImmutable.bind(provider),
    list: provider.list.bind(provider),
  };
  const right = await peer(path, "right", receiver, checkpoint),
    oracle = await peer(path, "oracle", provider, checkpoint, true);
  const { card, session } = await create(left, "https://example.com/initial.png"),
    original = session.doc,
    identity = readDocumentIdentity(session.doc),
    api = history(left, session);
  await prepared(left, card.contentId);
  const file = join(left.directory, "resources", "同路径.bin"),
    bytesA = Buffer.from("第一版原图".repeat(10000)),
    bytesB = Buffer.from("第二版不同原图".repeat(12000));
  writeFileSync(file, bytesA);
  await edit(left, session, file, "[A]".repeat(1000));
  const referenceA = String(readNodeDocument(session.doc).content[0]?.url);
  resourceReferenceId(referenceA);
  const first = (await api.list()).find(entry => entry.kind === "edit");
  if (!first) throw new Error("first edit missing");
  const previewA = await api.preview(first.sequence);
  expect(readFileSync(String(previewA.value.content[0]?.url))).toEqual(bytesA);
  const localId = localContentHistoryId(session.info.source);
  if (!localId) throw new Error("history source missing");
  const journal = left.cache.history.replay(localId, 1);
  try {
    expect(String(readNodeDocument(journal).content[0]?.url)).toBe(referenceA);
  } finally {
    journal.destroy();
  }
  await prepared(left, card.contentId);
  const document = documentId(left, card.contentId),
    firstId = versionId(left, document, first.sequence),
    before = archiveBytes(left);
  writeFileSync(file, bytesB);
  await edit(left, session, file, "[B]");
  const referenceB = String(readNodeDocument(session.doc).content[0]?.url);
  expect(referenceB).not.toBe(referenceA);
  const second = (await api.list()).find(
    entry => entry.kind === "edit" && entry.versionKey !== first.versionKey
  );
  if (!second) throw new Error("second edit missing");
  await api.preview(second.sequence);
  await prepared(left, card.contentId);
  for (const row of before) expect(archiveBytes(left)).toContainEqual(row);
  const sets = new HistoryResourceSets(left.db);
  const proof = sets.verify(firstId),
    frames = left.store.frames().map(hash),
    state = left.db
      .prepare("SELECT state FROM content_history_versions WHERE id=?")
      .pluck()
      .get(firstId) as Buffer,
    compressed = await compressHistoryPayload(state);
  if (!compressed) throw new Error("historical edit fixture should compress");
  left.store.write(db =>
    db
      .prepare("UPDATE content_history_versions SET state=?,payload_codec='gzip-v1' WHERE id=?")
      .run(compressed, firstId)
  );
  expect(left.store.frames().map(hash)).toEqual(frames);
  expect(sets.verify(firstId)).toEqual(proof);
  expect(proof.resources).toEqual([resourceReferenceId(referenceA)]);
  await left.sync.start();
  await right.sync.start();
  const opened = await right.runtime.open(
      { db: right.db, name: right.name },
      { contentId: localContent(right, document) }
    ),
    remote = right.runtime.requireSession(opened.documentId),
    remoteDoc = remote.doc,
    remoteApi = history(right, remote);
  const remoteFirst = (await remoteApi.list()).find(entry => entry.versionKey === first.versionKey);
  if (!remoteFirst) throw new Error("remote first edit missing");
  const waiting = await remoteApi.preview(remoteFirst.sequence);
  expect(waiting.pendingResourceCount).toBeGreaterThan(0);
  expect(waiting.value.content[0]?.url).toBe("");
  expect(JSON.stringify(waiting.value.content)).toContain("[A]");
  expect(text(remoteDoc)).toContain("[B]");
  delayed = false;
  await right.sync.flush();
  const received = await remoteApi.preview(remoteFirst.sequence);
  expect(received.pendingResourceCount).toBe(0);
  expect(readFileSync(String(received.value.content[0]?.url))).toEqual(bytesA);
  await edit(right, remote, undefined, "[右端保留]");
  const remoteSecond = (await remoteApi.list()).find(
    entry => entry.versionKey === second.versionKey
  );
  if (!remoteSecond) throw new Error("remote second edit missing");
  await remoteApi.apply({
    kind: "undo",
    operationId: randomUUID(),
    sequence: remoteSecond.sequence,
    versionKey: remoteSecond.versionKey,
  });
  expect(text(remoteDoc)).toContain("[右端保留]");
  expect(text(remoteDoc)).not.toContain("[B]");
  const restoring = await remoteApi.preview(remoteFirst.sequence);
  const restoreAction: DocumentHistoryAction = {
    kind: "restore",
    operationId: randomUUID(),
    sequence: remoteFirst.sequence,
    versionKey: remoteFirst.versionKey,
    expectedRevision: restoring.headRevision,
  };
  await remoteApi.apply(restoreAction);
  expect(remote.doc).toBe(remoteDoc);
  expect(readDocumentIdentity(remote.doc)).toEqual(identity);
  expect(String(readNodeDocument(remote.doc).content[0]?.url)).toBe(referenceA);
  await prepared(right, localContent(right, document));
  const retire = (key: string) =>
    right.store.write(db =>
      db
        .prepare(
          "INSERT OR IGNORE INTO content_history_retirements(version_id,document_id,version_key)VALUES(?,?,?)"
        )
        .run(JSON.stringify([document, key]), document, key)
    );
  retire(String(remoteFirst.versionKey));
  const acceptedState = Y.encodeStateAsUpdate(remote.doc),
    acceptedFrames = right.store.frames().map(hash);
  await remoteApi.apply(restoreAction);
  expect(Y.encodeStateAsUpdate(remote.doc)).toEqual(acceptedState);
  expect(right.store.frames().map(hash)).toEqual(acceptedFrames);
  await expect(remoteApi.apply({ ...restoreAction, operationId: randomUUID() })).rejects.toThrow(
    "历史版本不存在"
  );
  await edit(right, remote, undefined, "[C]");
  const local = localContentHistoryId(remote.info.source);
  if (!local) throw new Error("remote history scope missing");
  const operation = right.cache.history.list(local)[0]?.operationId;
  const inserted = (await remoteApi.list()).find(entry => entry.operationId === operation);
  if (!inserted) throw new Error("new edit not archived");
  const preceding = new LibraryHistory(right.db).previousVersion(document, inserted.sequence);
  retire(preceding.versionKey);
  expect((await remoteApi.preview(inserted.sequence)).canUndo).toBe(true);
  await expect(remoteApi.preview(preceding.sequence)).rejects.toThrow("历史版本不存在");
  await remoteApi.apply({
    kind: "undo",
    operationId: randomUUID(),
    sequence: inserted.sequence,
    versionKey: inserted.versionKey,
  });
  expect(text(remote.doc)).not.toContain("[C]");
  expect(text(remote.doc)).toContain("[A]");
  await prepared(right, localContent(right, document));
  const stale = await remoteApi.preview(inserted.sequence),
    rejectedOperation = randomUUID(),
    beforeRace = Y.encodeStateAsUpdate(remote.doc);
  const pending = remoteApi.apply({
    kind: "restore",
    operationId: rejectedOperation,
    sequence: inserted.sequence,
    versionKey: inserted.versionKey,
    expectedRevision: stale.headRevision,
  });
  retire(String(inserted.versionKey));
  await expect(pending).rejects.toThrow("历史版本不存在");
  expect(Y.encodeStateAsUpdate(remote.doc)).toEqual(beforeRace);
  expect(right.cache.history.operation(local, rejectedOperation)).toBeUndefined();
  for (let pass = 0; pass < 2; pass++) for (const side of [left, right]) await side.sync.flush();
  await left.runtime.refreshReplicaContent({ db: left.db, name: left.name });
  expect(session.doc).toBe(original);
  expect(String(readNodeDocument(session.doc).content[0]?.url)).toBe(referenceA);
  for (const side of [left, right, oracle]) {
    if (side === oracle) {
      await side.sync.start();
      await side.sync.flush();
    }
    expect(canonicalJson(side.store.logicalRows())).toBe(canonicalJson(left.store.logicalRows()));
    expect(side.store.outcomes().every(row => row.status === "applied")).toBe(true);
    for (const id of side.db
      .prepare("SELECT version_id FROM content_history_resources")
      .pluck()
      .all() as string[])
      new HistoryResourceSets(side.db).verify(id);
    expect(side.db.pragma("integrity_check", { simple: true })).toBe("ok");
    expect(side.db.pragma("foreign_key_check")).toEqual([]);
  }
  const report = {
    path,
    referenceA,
    referenceB,
    sha256A: hash(bytesA),
    sha256B: hash(bytesB),
    samePathOverwrite: true,
    archivedBytesPreserved: true,
    latePreview: true,
    fullReplay: true,
    events: left.store.frames().length,
    fullObjectiveComplete: false,
  };
  writeFileSync(join(path, "summary.json"), JSON.stringify(report, null, 2));
  writeFileSync(
    "../../output/replica-business/history-resource-runtime-latest.json",
    JSON.stringify(report, null, 2)
  );
}, 90000);

it("旧历史本机路径不借用今天的文件，预览保留文字并拒绝把未证明附件恢复进正文", async () => {
  const path = resolve("../../output/replica-business/history-resource-legacy", randomUUID());
  mkdirSync(path, { recursive: true });
  const relay = await startLocalReplicaRelay({ database: join(path, "relay.db") });
  cleanup.push(() => relay.close());
  const provider = new LoopbackReplicaProvider(relay.url, relay.token);
  const file = join(path, "legacy", "resources", "旧同路径.bin");
  mkdirSync(join(path, "legacy", "resources"), { recursive: true });
  writeFileSync(file, "今天的文件不属于旧版本");
  const left = await peer(path, "legacy", provider),
    { card, session } = await create(left, "https://example.com/initial.png"),
    api = history(left, session);
  // 旧日志在规范资源协议接管前已经提交；不能从当前同路径文件倒推当时的字节。
  host.databases.delete(left.name);
  await left.runtime.acceptUpdates(
    session,
    candidate(session, file, "[旧历史文字]"),
    () => undefined
  );
  host.databases.set(left.name, left.db);
  const entry = (await api.list()).find(row => row.kind === "edit");
  if (!entry) throw new Error("legacy edit missing");
  const before = archiveBytes(left),
    imports = vi.spyOn(left.files, "importFile"),
    preview = await api.preview(entry.sequence);
  expect(preview.unavailableResourceCount).toBeGreaterThan(0);
  expect(preview.canRestore).toBe(false);
  expect(preview.canUndo).toBe(false);
  expect(preview.value.content[0]?.url).toBe("");
  expect(JSON.stringify(preview.value.content)).toContain("[旧历史文字]");
  expect(imports).not.toHaveBeenCalled();
  const state = Y.encodeStateAsUpdate(session.doc);
  for (const kind of ["restore", "undo"] as const)
    await expect(
      api.apply({
        kind,
        operationId: randomUUID(),
        sequence: entry.sequence,
        versionKey: entry.versionKey,
        expectedRevision: preview.headRevision,
      })
    ).rejects.toThrow("可验证的历史副本");
  expect(Y.encodeStateAsUpdate(session.doc)).toEqual(state);
  for (const row of before) {
    const current = archiveBytes(left).find(
      value => (value as { id: string }).id === (row as { id: string }).id
    ) as { state: Buffer };
    expect(current.state).toEqual((row as { state: Buffer }).state);
  }
  await prepared(left, card.contentId);
  await left.sync.start();
  await left.sync.flush();
  const right = await peer(path, "readonly-receiver", provider, left.store.checkpoint());
  await right.sync.start();
  await vi.waitFor(async () => {
    await left.sync.flush();
    await right.sync.flush();
    expect(archiveBytes(right)).toEqual(archiveBytes(left));
  });
  const opened = await right.runtime.open(
    { db: right.db, name: right.name },
    { contentId: localContent(right, documentId(left, card.contentId)) }
  );
  const remote = history(right, right.runtime.requireSession(opened.documentId));
  const remoteEntry = (await remote.list()).find(row => row.versionKey === entry.versionKey);
  if (!remoteEntry) throw new Error("缺件历史未随完整基线保留");
  const remotePreview = await remote.preview(remoteEntry.sequence);
  expect(remotePreview.unavailableResourceCount).toBe(preview.unavailableResourceCount);
  expect(remotePreview.canRestore).toBe(false);
  expect(remotePreview.canUndo).toBe(false);
  expect(remotePreview.value.content[0]?.url).toBe("");
  expect(JSON.stringify(remotePreview.value.content)).toContain("[旧历史文字]");
  const missing = createUnavailableResource(
    left.store.configuration.source,
    "~/.editor/resources/missing-original.png",
    bytes => createHash("sha256").update(bytes).digest("hex")
  );
  left.store.write(db =>
    db
      .prepare("INSERT INTO resource_blobs(id,manifest)VALUES(?,?)")
      .run(missing.rootHash, canonicalJson(missing))
  );
  await edit(left, session, `tau-resource:${missing.rootHash}`, "[缺原件描述]");
  await prepared(left, card.contentId);
  const missingEntry = (await api.list())[0];
  if (!missingEntry) throw new Error("缺件描述历史未保存");
  const missingPreview = await api.preview(missingEntry.sequence);
  expect(missingPreview.unavailableResourceCount).toBe(1);
  expect(missingPreview.pendingResourceCount).toBe(0);
  expect(missingPreview.canRestore).toBe(false);
  expect(missingPreview.value.content[0]?.url).toBe("");
  const retained = Y.encodeStateAsUpdate(session.doc);
  await expect(
    api.apply({
      kind: "restore",
      operationId: randomUUID(),
      sequence: missingEntry.sequence,
      versionKey: missingEntry.versionKey,
      expectedRevision: missingPreview.headRevision,
    })
  ).rejects.toThrow("可验证的历史副本");
  expect(Y.encodeStateAsUpdate(session.doc)).toEqual(retained);
  await left.sync.flush();
  await right.sync.flush();
  const receivedEntry = (await remote.list()).find(
    row => row.versionKey === missingEntry.versionKey
  );
  if (!receivedEntry) throw new Error("缺件描述历史未跨端接收");
  const receivedPreview = await remote.preview(receivedEntry.sequence);
  expect(receivedPreview.unavailableResourceCount).toBe(1);
  expect(receivedPreview.canRestore).toBe(false);
  expect(receivedPreview.value.content[0]?.url).toBe("");
});

it("附件导入、日志和清单事务失败不确认输入，换连接取消后重试不会污染历史原件", async () => {
  const path = resolve("../../output/replica-business/history-resource-recovery", randomUUID());
  mkdirSync(path, { recursive: true });
  const provider: ReplicaObjectProvider = {
      get: async () => undefined,
      putImmutable: async () => undefined,
      list: async () => ({ names: [] }),
    },
    left = await peer(path, "recovery", provider),
    { session, card } = await create(left, "https://example.com/initial.png"),
    api = history(left, session);
  await prepared(left, card.contentId);
  const file = join(left.directory, "resources", "故障.bin");
  writeFileSync(file, "故障前原件");
  const state = Y.encodeStateAsUpdate(session.doc),
    rows = archiveBytes(left),
    native = () =>
      left.cache.db.prepare("SELECT * FROM document_history_entries ORDER BY sequence").all(),
    initial = native();
  for (const method of ["importFile", "append"] as const) {
    const fault =
      method === "importFile"
        ? vi
            .spyOn(left.files, "importFile")
            .mockRejectedValueOnce(new Error("history resource fault"))
        : vi.spyOn(left.cache, "append").mockImplementationOnce(() => {
            throw new Error("history resource fault");
          });
    try {
      await expect(edit(left, session, file, "[失败]")).rejects.toThrow("history resource fault");
    } finally {
      fault.mockRestore();
    }
    expect(Y.encodeStateAsUpdate(session.doc)).toEqual(state);
    expect(native()).toEqual(initial);
    expect(archiveBytes(left)).toEqual(rows);
  }
  const original = left.files.importFile.bind(left.files),
    replacement = new Database(":memory:"),
    fault = vi.spyOn(left.files, "importFile").mockImplementationOnce(async (...args) => {
      const ref = await original(...args);
      host.databases.set(left.name, replacement);
      return ref;
    });
  try {
    await expect(edit(left, session, file, "[取消]")).rejects.toThrow("来源已变化");
  } finally {
    fault.mockRestore();
    host.databases.set(left.name, left.db);
    replacement.close();
  }
  expect(Y.encodeStateAsUpdate(session.doc)).toEqual(state);
  expect(native()).toEqual(initial);
  await edit(left, session, file, "[成功]");
  const entry = (await api.list()).find(row => row.kind === "edit");
  if (!entry) throw new Error("edit missing");
  left.db.exec(
    "CREATE TEMP TRIGGER fail_history_resources BEFORE INSERT ON content_history_resources BEGIN SELECT RAISE(ABORT,'inventory fault'); END"
  );
  try {
    await expect(api.preview(entry.sequence)).rejects.toThrow("inventory fault");
  } finally {
    left.db.exec("DROP TRIGGER fail_history_resources");
  }
  expect(left.db.prepare("SELECT 1 FROM content_history_resources").get()).toBeUndefined();
  const preview = await api.preview(entry.sequence);
  expect(readFileSync(String(preview.value.content[0]?.url))).toEqual(Buffer.from("故障前原件"));
  await prepared(left, card.contentId);
  const document = documentId(left, card.contentId),
    id = versionId(left, document, entry.sequence),
    sets = new HistoryResourceSets(left.db),
    saved = sets.verify(id);
  // 通过底层连接模拟损坏，不发布篡改事实；原始历史必须保持不变并在读取时拒绝。
  left.store.driver.db
    .prepare("UPDATE content_history_resources SET data=? WHERE version_id=?")
    .run(canonicalJson({ ...saved, stateHash: "0".repeat(64) }), id);
  expect(() => sets.verify(id)).toThrow("原版本不一致");
  expect(() => new HistoryResourceSets(left.store.driver.db).prepareVersion(id)).toThrow(
    "资源清单矛盾"
  );
  await expect(api.preview(entry.sequence)).rejects.toThrow("未进入复制事务的写入");
});

it("历史资源清单按持久缺口分页，重开后继续且最后一页前不发布正文范围", async () => {
  const path = resolve("../../output/replica-business/history-resource-pagination", randomUUID());
  mkdirSync(path, { recursive: true });
  const relay = await startLocalReplicaRelay({ database: join(path, "relay.db") });
  cleanup.push(() => relay.close());
  const provider = new LoopbackReplicaProvider(relay.url, relay.token);
  let side = await peer(path, "pagination", provider);
  const checkpoint = side.store.checkpoint(),
    right = await peer(path, "right", provider, checkpoint),
    oracle = await peer(path, "oracle", provider, checkpoint, true);
  const file = join(side.directory, "resources", "retained-history.bin"),
    bytes = Buffer.from("retained original attachment".repeat(2048));
  writeFileSync(file, bytes);
  const { session, card } = await create(side, file),
    localId = localContentHistoryId(session.info.source);
  const reference = String(readNodeDocument(session.doc).content[0]?.url);
  resourceReferenceId(reference);
  if (!localId) throw new Error("local history identity missing");
  for (let index = 0; index < 110; index++) {
    await edit(side, session, undefined, `[${index}]`);
    side.cache.history.seal(localId);
  }
  const prepare = async () => {
    host.directory = side.directory;
    return side.runtime.prepareContent({ db: side.db, name: side.name }, card.contentId);
  };
  expect(await prepare()).toMatchObject({ status: "prepared", pending: true });
  expect(side.store.flushPublications().pending).toBe(true);
  const missing = () =>
    Number(
      side.db
        .prepare(
          "SELECT count(*) FROM content_history_versions v LEFT JOIN content_history_resources r ON r.version_id=v.id WHERE r.version_id IS NULL"
        )
        .pluck()
        .get()
    );
  const remaining = missing();
  expect(remaining).toBeGreaterThan(16);
  await side.close();
  side = await peer(path, "pagination", provider);
  expect(missing()).toBe(remaining);
  expect(await prepare()).toMatchObject({ status: "prepared", pending: true });
  expect(missing()).toBe(remaining - 16);
  expect(side.store.flushPublications().pending).toBe(true);
  while (missing()) await prepare();
  expect(await prepare()).toMatchObject({ status: "prepared", pending: false });
  expect(missing()).toBe(0);
  expect(side.store.flushPublications().pending).toBe(false);
  const original = archiveBytes(side);
  expect(retainLibraryHistory(side.db)).toMatchObject({ deferred: false, processed: false });
  expect(archiveBytes(side)).toEqual(original);
  const reader = new LibraryHistory(side.db);
  expect(reader.list(documentId(side, card.contentId))).toHaveLength(50);
  expect(
    side.db.prepare("SELECT count(*) FROM content_history_retirements").pluck().get()
  ).toBeGreaterThan(0);
  for (const id of side.db
    .prepare("SELECT version_id FROM content_history_resources")
    .pluck()
    .all() as string[])
    new HistoryResourceSets(side.db).verify(id);
  for (const target of [side, right, oracle]) await target.sync.start();
  for (let round = 0; round < 2; round++)
    for (const target of [side, right, oracle]) await target.sync.flush();
  const markers = side.db
    .prepare("SELECT * FROM content_history_retirements ORDER BY version_id")
    .all();
  const doc = documentId(side, card.contentId);
  for (const target of [side, right, oracle]) {
    expect(
      target.db.prepare("SELECT * FROM content_history_retirements ORDER BY version_id").all()
    ).toEqual(markers);
    expect(canonicalJson(target.store.logicalRows())).toBe(canonicalJson(side.store.logicalRows()));
    const reader = new LibraryHistory(target.db),
      first = reader.list(doc),
      second = reader.list(doc, first.at(-1)?.sequence);
    expect([...first, ...second]).toHaveLength(100);
    for (const row of [...first, ...second]) {
      const replay = reader.replay(doc, row.sequence);
      replay.destroy();
    }
    for (const id of target.db
      .prepare("SELECT version_id FROM content_history_resources")
      .pluck()
      .all() as string[])
      new HistoryResourceSets(target.db).verify(id);
    const resolved = await target.files.resolve(reference);
    if (!resolved) throw new Error("retained attachment missing");
    expect(readFileSync(resolved)).toEqual(bytes);
  }
  expect(() => side.store.write(db => db.exec("DELETE FROM content_history_retirements"))).toThrow(
    "只追加"
  );
  const oldFrames = side.store.frames();
  CardTable.deleteCard(side.db, card.id);
  for (let round = 0; round < 2; round++)
    for (const target of [side, right, oracle]) await target.sync.flush();
  for (const target of [side, right, oracle]) {
    for (const frame of oldFrames) await target.store.receive(frame);
    target.store.reconcile();
    expect(archiveBytes(target)).toEqual(original);
    expect(target.db.prepare("SELECT id FROM cards").all()).toEqual([]);
    expect(
      Number(
        target.db
          .prepare("SELECT ref_count FROM contents WHERE id=?")
          .pluck()
          .get(localContent(target, doc))
      )
    ).toBe(0);
    expect(
      target.db.prepare("SELECT * FROM content_history_retirements ORDER BY version_id").all()
    ).toEqual(markers);
    expect(target.store.outcomes().every(outcome => outcome.status === "applied")).toBe(true);
  }
  const late = await peer(path, "late", provider, side.store.checkpoint());
  await late.sync.start();
  await late.sync.flush();
  expect(archiveBytes(late)).toEqual(original);
  expect(late.db.prepare("SELECT id FROM cards").all()).toEqual([]);
  expect(
    late.db.prepare("SELECT * FROM content_history_retirements ORDER BY version_id").all()
  ).toEqual(markers);
  expect(canonicalJson(late.store.logicalRows())).toBe(canonicalJson(side.store.logicalRows()));
  const report = {
    directory: path,
    edits: 110,
    actors: 4,
    retirements: markers.length,
    retainedVersions: 100,
    originalResourcesVerified: true,
    retirementBeforePublication: true,
    reopen: true,
    parentDeletion: true,
    oldFramesDoNotRevive: true,
    attachmentBytesEqual: true,
    checkpointAfterParentDeletion: true,
    immutableMarkers: true,
    physicalReclamationComplete: false,
    fullObjectiveComplete: false,
  };
  writeFileSync(join(path, "summary.json"), JSON.stringify(report, null, 2));
  writeFileSync(
    resolve("../../output/replica-business/history-retirement-resources-latest.json"),
    JSON.stringify(report, null, 2)
  );
}, 120000);

// @vitest-environment node
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import type { ReplicaResourceFiles } from "../../main/modules/database-replication/resource-files";
const host = vi.hoisted(() => ({
  directory: "",
  databases: new Map<string, Database.Database>(),
  resources: new Map<string, ReplicaResourceFiles>(),
}));
vi.mock("electron", () => ({
  app: { getPath: () => host.directory },
  BrowserWindow: { getAllWindows: () => [], fromWebContents: () => ({ id: 1 }) },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
}));
vi.mock("../../main/modules/database", () => ({
  default: { databases: host.databases, getDatabase: (name: string) => host.databases.get(name) },
}));
vi.mock("../../main/utils/PathUtil", () => ({ default: { getAppDir: () => host.directory } }));
vi.mock("../../main/modules/video-note-index-queue");
const mobileHost = vi.hoisted(() => ({
  service: undefined as
    | import("../../../../mobile/src/services/ai/service").MobileAiService
    | undefined,
  invoke: undefined as
    | ((command: string, input: Record<string, unknown>) => Promise<unknown>)
    | undefined,
}));
vi.mock("../../../../mobile/node_modules/@tauri-apps/api/core.js", () => ({
  invoke: (command: string, input: Record<string, unknown>) => {
    if (!mobileHost.invoke) throw new Error(`unexpected mobile command ${command}`);
    return mobileHost.invoke(command, input);
  },
}));
vi.mock("../../../../mobile/src/services/ai", () => ({
  getMobileAiService: () => {
    if (!mobileHost.service) throw new Error("mobile validation service is closed");
    return mobileHost.service;
  },
}));
vi.mock("../../../../mobile/src/services/aiChat/hostTools", () => ({
  registerHostCapabilities: () => ({ toolIds: [], dispose: () => undefined }),
}));
vi.mock("../../../../mobile/src/services/aiChat/customMcp", () => ({
  syncCustomMcpServers: () => () => undefined,
}));
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { isAbsolute, join, resolve } from "node:path";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { contentResourceFixture } from "./content-resource-fixture";
import { verifyPublishedFrames } from "./fixture";
import {
  startLocalReplicaRelay,
  LoopbackReplicaProvider,
} from "../../main/modules/database-replication/local-relay";
import type { ReplicaObjectProvider } from "@tau/database-replication/transport";
import {
  captureMediaSessionLogs,
  receiveMediaSessionLogs,
  readSessionResource,
} from "../../main/modules/database-replication/prepare-pdf-sources";
import ChatSessionTable from "../../main/modules/tables/chat-session";
import { installSessionProjection } from "../../main/modules/pi-session-files";
import { chatSessionDirOfDb } from "../../main/modules/pi-session-paths";
import DatabaseConnection from "better-sqlite3";
import { MobileAiService } from "../../../../mobile/src/services/ai/service";
import * as mobileNative from "../../../../mobile/src/services/ai/native";
import {
  createChat,
  openChat,
  sendMessage,
  refreshChatLibrary,
  releaseChatLibrary,
  useChatStore,
} from "../../../../mobile/src/services/aiChat/chatController";
import { scriptedFetch } from "../../../../mobile/validation/ai/fixtures";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { createMobileReplicaEndpoint } from "../../../../mobile/src/services/replica-endpoint";
import { MobileReplicaResources } from "../../../../mobile/src/services/replica-resources";
import { mobilePdfSessionSync } from "../../../../mobile/src/services/replica-session-preparation";
import { mobileReplicaCodecs } from "../../../../mobile/src/services/replica-codecs";
import { mobileContentReplicaProjection } from "../../../../mobile/src/services/replica-content-projection";
import {
  mainReplicaCaptureTables,
  mainReplicaStoreOptions,
} from "@tau/database-replication/main/storage";
import { auditMainReplicationCatalog } from "@tau/db-schema/main-replication";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { AutomaticReplicaSync } from "@tau/database-replication/transport";
import SCHEMA_REVISION from "@tau/db-schema/schema/main-version.json";
import { nativeResourcePort, prepareNativeResourceExecutable } from "./native-resource-port";

let mobileNativeExecutable: string | undefined;
let mobileNativeBuildLog: string | undefined;
beforeAll(() => {
  if (process.env.TAU_MOBILE_CHAT_SESSION_PRESSURE !== "1") return;
  mobileNativeBuildLog = resolve(
    "../../output/replica-business",
    `mobile-chat-native-build-${randomUUID()}.log`
  );
  mobileNativeExecutable = prepareNativeResourceExecutable(mobileNativeBuildLog);
}, 120000);

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  host.databases.clear();
  host.resources.clear();
  vi.restoreAllMocks();
});

// 分支接收必须保留原文件前缀，冷重开后的续写仍属于本机原分支。
it.runIf(process.env.TAU_CHAT_SESSION_PRESSURE === "1")(
  "完整规则下SDK离线会话分支与附件经真实提交失败和HTTP故障后保留原输入，冷重开仍可续写",
  async () => {
    const root = resolve("../../output/replica-business/chat-session-pressure", randomUUID());
    mkdirSync(root, { recursive: true });
    host.directory = root;
    const relay = await startLocalReplicaRelay({ database: join(root, "relay.db") });
    cleanup.push(() => relay.close());
    const actual = new LoopbackReplicaProvider(relay.url, relay.token),
      control = { offline: false, lost: false, corrupt: false },
      puts: string[] = [];
    let lost = 0,
      corrupt = 0,
      commitFailures = 0;
    const check = () => undefined;
    const provider: ReplicaObjectProvider = {
      async get(name) {
        if (control.offline) throw new Error("chat provider 503");
        const bytes = await actual.get(name);
        if (control.corrupt && bytes && name.includes("/resources/chunks/")) {
          control.corrupt = false;
          corrupt++;
          const bad = Buffer.from(bytes);
          bad[0] ^= 1;
          return bad;
        }
        return bytes;
      },
      async putImmutable(name, bytes) {
        if (control.offline) throw new Error("chat provider 503");
        puts.push(name);
        await actual.putImmutable(name, bytes);
        if (control.lost) {
          control.lost = false;
          lost++;
          throw new Error("chat upload acknowledgement lost");
        }
      },
      async list(prefix, after) {
        if (control.offline) throw new Error("chat provider 503");
        return actual.list(prefix, after);
      },
    };
    const { peer } = contentResourceFixture(host, cleanup, false, true, "idle-prefetch"),
      left = await peer(root, "left", provider),
      baseline = left.store.checkpoint(),
      right = await peer(root, "right", provider, baseline),
      oracle = await peer(root, "oracle", provider, baseline, true);
    type Peer = typeof left;
    const captureCaches = new Map<Peer, Map<string, string>>(),
      receiveCaches = new Map<Peer, Map<string, string>>();
    const file = (side: Peer) => {
      const directory = chatSessionDirOfDb(side.db);
      if (!directory) throw new Error("session directory missing");
      mkdirSync(directory, { recursive: true });
      return join(directory, "conversation.jsonl");
    };
    const source = (side: Peer) =>
      side.db.prepare("SELECT source_id FROM library_identity").pluck().get() as string;
    const capture = (side: Peer, deferred?: Set<string>) => {
      let cache = captureCaches.get(side);
      if (!cache) captureCaches.set(side, (cache = new Map()));
      return captureMediaSessionLogs(
        side.db,
        {
          source: source(side),
          deferChanged: deferred ? id => deferred.add(id) : undefined,
          files: side.files,
          directory: join(side.directory, "staging"),
          localPath: reference => (isAbsolute(reference) ? reference : null),
          download: async () => {
            throw new Error("session inputs use owned files");
          },
          read: async reference => {
            const bytes = await readSessionResource(side.files, reference, check);
            if (!bytes) throw new Error("session original not ready");
            return bytes;
          },
          check,
        },
        cache
      );
    };
    const receive = (side: Peer, deferred?: Set<string>) => {
      let cache = receiveCaches.get(side);
      if (!cache) receiveCaches.set(side, (cache = new Map()));
      return receiveMediaSessionLogs(side.db, {
        deferred,
        source: source(side),
        read: reference => readSessionResource(side.files, reference, check),
        install: async (path, before, after, current) =>
          installSessionProjection(path, before, after, current),
        check,
        cache,
      });
    };
    const drain = async (side: Peer, retryCorrupt = false) => {
      for (let remaining = 512; remaining > 0; remaining--) {
        try {
          await side.sync.flush();
        } catch (error) {
          if (!retryCorrupt) throw error;
          expect(error).toBeInstanceOf(Error);
          expect((error as Error).message).toContain("REPLICA_RESOURCES_INVALID");
          expect(control.corrupt).toBe(false);
          expect(corrupt).toBe(1);
          continue;
        }
        if (side.sync.status.resources?.pending === 0) {
          expect(side.sync.status.resources.failed).toEqual([]);
          expect(side.sync.status.phase).toBe("idle");
          return;
        }
      }
      throw new Error("chat resource paging did not finish");
    };
    const header = {
        type: "session",
        version: 3,
        id: "conversation",
        timestamp: "2026-12-07T00:00:00Z",
        cwd: "",
      },
      ancestor = {
        type: "message",
        id: "ancestor",
        parentId: null,
        timestamp: "2026-12-07T00:00:00Z",
        message: { role: "user", content: "共同输入", timestamp: 1 },
      };
    writeFileSync(file(left), JSON.stringify(header) + "\n" + JSON.stringify(ancestor) + "\n");
    ChatSessionTable.create(left.db, {
      id: "conversation",
      scope: "main-chat",
      sessionFile: "conversation.jsonl",
      createTime: 1,
    });
    await capture(left);
    for (const side of [left, right, oracle]) await side.sync.start();
    await drain(left);
    for (const side of [right, oracle]) {
      await drain(side);
      await receive(side);
      await side.sync.stop();
    }
    const inputs: {
      actor: string;
      round: number;
      messageId: string;
      displayId: string;
      text: string;
      file: string;
      bytes: string;
    }[] = [];
    const peers = [left, right];
    control.offline = true;
    for (let round = 0; round < 16; round++)
      for (const side of peers) {
        const sdk = SessionManager.open(file(side)),
          text = `${side.name}:${round}:真实会话输入`,
          bytes = Buffer.from(`${side.name}:${round}:附件\0`.repeat(64)),
          attachment = join(side.directory, "resources", `input-${round}.bin`);
        writeFileSync(attachment, bytes);
        const messageId = sdk.appendMessage({
            role: "user",
            content: text,
            timestamp: 100 + round,
          }),
          displayId = sdk.appendCustomEntry("desktop-display", {
            modelText: text,
            content: [
              { type: "text", text },
              { type: "file", file: attachment, name: `input-${round}.bin` },
            ],
          });
        inputs.push({
          actor: side.name,
          round,
          messageId,
          displayId,
          text,
          file: attachment,
          bytes: bytes.toString("hex"),
        });
        if (round % 4 === 0) {
          const records = side.db
              .prepare("SELECT id,material FROM chat_session_records ORDER BY id")
              .all(),
            original = readFileSync(file(side));
          side.db.exec(
            "CREATE TEMP TABLE chat_commit_parent(id INTEGER PRIMARY KEY);CREATE TEMP TABLE chat_commit_child(parent INTEGER REFERENCES chat_commit_parent(id) DEFERRABLE INITIALLY DEFERRED);CREATE TEMP TRIGGER fail_chat_commit AFTER INSERT ON main.chat_session_records BEGIN INSERT INTO chat_commit_child VALUES(-1);END"
          );
          await expect(capture(side)).rejects.toThrow("FOREIGN KEY constraint failed");
          expect(
            side.db.prepare("SELECT id,material FROM chat_session_records ORDER BY id").all()
          ).toEqual(records);
          expect(readFileSync(file(side))).toEqual(original);
          side.db.exec(
            "DROP TRIGGER fail_chat_commit;DROP TABLE chat_commit_child;DROP TABLE chat_commit_parent"
          );
          commitFailures++;
        }
        await capture(side);
        ChatSessionTable.update(side.db, "conversation", { messageCount: round + 2 });
      }
    const prefixes = peers.map(side => readFileSync(file(side)));
    await expect(left.sync.flush()).rejects.toThrow("chat provider 503");
    control.offline = false;
    control.lost = true;
    await expect(left.sync.flush()).rejects.toThrow("chat upload acknowledgement lost");
    await drain(left);
    await left.sync.stop();
    await right.sync.start();
    await drain(right);
    for (const side of [left, right, oracle]) {
      for (const origin of peers)
        for (const frame of origin.store.frames().reverse()) {
          await side.store.receive(frame);
          await side.store.receive(frame);
        }
      side.store.reconcile();
    }
    const beforeCorruptDownload = readFileSync(file(oracle));
    control.corrupt = true;
    await expect(oracle.sync.start()).rejects.toThrow("REPLICA_RESOURCES_INVALID");
    expect(readFileSync(file(oracle))).toEqual(beforeCorruptDownload);
    await drain(oracle, true);
    for (const side of [left, right, oracle]) {
      await side.sync.start();
      await drain(side);
      await receive(side);
      expect(side.store.logicalRows()).toEqual(oracle.store.logicalRows());
      expect((await capture(side)).prepared).toBe(0);
      expect(side.db.pragma("foreign_key_check")).toEqual([]);
      expect(side.db.pragma("integrity_check", { simple: true })).toBe("ok");
    }
    for (const [index, side] of peers.entries())
      expect(readFileSync(file(side)).subarray(0, prefixes[index].length)).toEqual(prefixes[index]);
    const originalPuts = puts.length;
    await left.close();
    const reopened = await peer(root, "left", provider);
    await reopened.sync.start();
    await drain(reopened);
    await receive(reopened);
    expect(puts.slice(originalPuts)).toEqual([]);
    const sdk = SessionManager.open(file(reopened)),
      resumed = sdk.appendMessage({ role: "user", content: "冷重开后继续输入", timestamp: 1000 });
    await capture(reopened);
    await drain(reopened);
    for (const side of [right, oracle]) {
      await drain(side);
      await receive(side);
      expect(side.store.logicalRows()).toEqual(reopened.store.logicalRows());
    }
    for (const side of [reopened, right, oracle]) {
      const messages = SessionManager.open(file(side))
        .getEntries()
        .flatMap(entry =>
          entry.type === "message" && entry.message.role === "user" ? [entry.message.content] : []
        );
      expect(new Set(messages)).toEqual(
        new Set(["共同输入", ...inputs.map(input => input.text), "冷重开后继续输入"])
      );
      expect(messages).toHaveLength(inputs.length + 2);
    }
    expect(SessionManager.open(file(reopened)).getEntry(resumed)?.type).toBe("message");
    expect(commitFailures).toBeGreaterThan(0);
    expect(lost).toBeGreaterThan(0);
    expect(corrupt).toBeGreaterThan(0);
    const published = await verifyPublishedFrames(reopened.db, actual, reopened.sync.eventsRoot);
    await reopened.sync.stop();
    // 首批提交后活动会话继续写入，旧候选不能覆盖新消息，重试也不能重复归档前缀。
    const concurrent = SessionManager.open(file(reopened));
    const append = (text: string) =>
      concurrent.appendMessage({ role: "user", content: text, timestamp: 2000 });
    const added = Array.from({ length: 128 }, (_, index) => append(`分段消息 ${index}`));
    const stop = reopened.store.onCommitted(change => {
      if (!change.tables.includes("chat_session_records")) return;
      stop();
      added.push(append("并发追加"));
    });
    const deferred = new Set<string>();
    await capture(reopened, deferred);
    expect(deferred.has("conversation")).toBe(true);
    const latest = readFileSync(file(reopened));
    await receive(reopened, deferred);
    expect(readFileSync(file(reopened))).toEqual(latest);
    await capture(reopened);
    await receive(reopened);
    expect(readFileSync(file(reopened))).toEqual(latest);
    const archived = reopened.db
      .prepare(
        "SELECT json_extract(material, '$.nativeId') FROM chat_session_records WHERE session_id=?"
      )
      .pluck()
      .all("conversation");
    const expected = new Set(added);
    expect(archived.filter(id => expected.has(String(id))).sort()).toEqual(added.sort());

    writeFileSync(
      join(root, "summary.json"),
      JSON.stringify(
        {
          passed: true,
          fullDeclarations: true,
          rounds: 16,
          inputs,
          commitFailures,
          lostAcknowledgements: lost,
          corruptDownloads: corrupt,
          coldPuts: 0,
          continuedInputId: resumed,
          publishedFrames: published,
          fullObjectiveComplete: false,
        },
        null,
        2
      )
    );
    console.info("[chat-session-pressure]", root);
  },
  180000
);

it.runIf(process.env.TAU_MOBILE_CHAT_SESSION_PRESSURE === "1")(
  "移动实际聊天发送经Rust持久会话、WASM捕获和HTTP双向接收后保留离线分支及原输入",
  async () => {
    const root = resolve(
      "../../output/replica-business/mobile-chat-session-pressure",
      randomUUID()
    );
    mkdirSync(root, { recursive: true });
    host.directory = root;
    const relay = await startLocalReplicaRelay({ database: join(root, "relay.db") });
    cleanup.push(() => relay.close());
    const actual = new LoopbackReplicaProvider(relay.url, relay.token),
      puts: string[] = [];
    const control = { offline: false, lose: false, corrupt: false };
    let failedCommits = 0,
      corruptedDownloads = 0;
    const provider: ReplicaObjectProvider = {
      async get(name) {
        if (control.offline) throw new Error("mobile chat provider 503");
        const bytes = await actual.get(name);
        // 只破坏桌面溢出行的下载，避免误伤移动本机原件上传后的校验回读。
        if (
          control.corrupt &&
          bytes &&
          name.includes("/resources/chunks/") &&
          Buffer.from(bytes).includes("桌面离线输入-0")
        ) {
          control.corrupt = false;
          corruptedDownloads++;
          const bad = Buffer.from(bytes);
          bad[0] ^= 1;
          return bad;
        }
        return bytes;
      },
      async putImmutable(name, bytes) {
        if (control.offline) throw new Error("mobile chat provider 503");
        puts.push(name);
        await actual.putImmutable(name, bytes);
        if (control.lose) {
          control.lose = false;
          throw new Error("mobile chat acknowledgement lost");
        }
      },
      async list(prefix, after) {
        if (control.offline) throw new Error("mobile chat provider 503");
        return actual.list(prefix, after);
      },
    };
    const { peer, namespace } = contentResourceFixture(host, cleanup, false, true, "idle-prefetch");
    const seed = await peer(root, "native", provider, undefined, false, db => {
      db.prepare("UPDATE library_identity SET source_id=?,baseline_id=? WHERE id=1").run(
        namespace.source,
        namespace.epoch
      );
      db.prepare(
        "INSERT OR REPLACE INTO schema_meta(key,value,updated_at)VALUES('local_generation','generation',1)"
      ).run();
    });
    const baseline = seed.store.checkpoint(),
      file = join(seed.directory, "library.db");
    await seed.store.driver.db.backup(file);
    await seed.close();
    const desktop = await peer(root, "desktop", provider, baseline),
      oracle = await peer(root, "oracle", provider, baseline, true);
    let port = nativeResourcePort(seed.directory, join(root, "native.log"), {
      test: "database::capture::tests::native_capture_ports",
      environment: { TAU_NATIVE_CAPTURE_DB: file },
      marker: "TAU_NATIVE_CAPTURE_REPLY:",
      executable: mobileNativeExecutable,
    });
    cleanup.push(() => port.close());
    let serial: Promise<unknown> = Promise.resolve();
    const native = <T>(input: object): Promise<T> => {
      const next = serial.then(() => port.request<T>(input));
      serial = next.catch(() => undefined);
      return next;
    };
    const raw = new DatabaseConnection(file, { readonly: true, fileMustExist: true });
    cleanup.push(() => {
      raw.close();
    });
    const policies = auditMainReplicationCatalog(readReplicationCatalog(raw)).policies;
    const configuration = {
      sourceId: namespace.source,
      epoch: namespace.epoch,
      actor: "native",
      generation: "generation",
      profileHash: seed.store.profile.hash,
      tables: mainReplicaCaptureTables(policies),
    };
    const scope = { database: "library", configuration };
    // 合成来源由Node建立首次基线，在启动真实移动宿主前补齐该基线的捕获登记。
    const setup = new DatabaseConnection(file);
    setup
      .prepare("INSERT INTO replica_capture_state VALUES('main',?,?)")
      .run(JSON.stringify(configuration), setup.pragma("schema_version", { simple: true }));
    setup.close();
    await native({ action: "registration", scope, profile: seed.store.profile });
    const transport = async <T>(command: string, { payload }: { payload: unknown }): Promise<T> => {
      const value = payload as Record<string, unknown>;
      switch (command) {
        case "replica_capture_observe":
          return native<T>({ action: "observe", scope: payload });
        case "replica_capture_snapshot":
          return native<T>({ action: "snapshot" });
        case "replica_capture_tail":
          return native<T>({ action: "tail", request: payload });
        case "replica_capture_inverse":
          return native<T>({ action: "inverse", ...value });
        case "replica_capture_commit":
          return native<T>({ action: "convert", ...value });
        case "replica_endpoint":
          return native<T>({ action: "endpoint", payload });
        case "replica_pdf_sessions":
          return native<T>({ action: "pdfSessions", request: payload });
        case "library_resource":
          return native<T>({ action: "libraryResource", payload });
        default:
          throw new Error(`unexpected replica command ${command}`);
      }
    };
    mobileHost.invoke = (command, input) => {
      const leaseId = input.leaseId;
      switch (command) {
        case "ai_library_acquire":
          return native({ action: "aiLease", method: "acquire", databaseName: input.databaseName });
        case "ai_library_assert":
          return native({ action: "aiLease", method: "assert", leaseId });
        case "ai_library_release":
          return native({ action: "aiLease", method: "release", leaseId });
        case "ai_run_active":
          return native({ action: "aiRun", ...input });
        case "ai_session_create":
          return native({ action: "aiSession", method: "create", leaseId, input: input.input });
        case "ai_session_read":
          return native({
            action: "aiSession",
            method: "read",
            leaseId,
            id: input.sessionId,
            offset: input.offset,
          });
        case "ai_session_patch":
          return native({
            action: "aiSession",
            method: "patch",
            leaseId,
            id: input.sessionId,
            revision: input.expectedRevision,
            patch: input.patch,
          });
        case "ai_session_remove":
          return native({
            action: "aiSession",
            method: "remove",
            leaseId,
            id: input.sessionId,
            revision: input.expectedRevision,
          });
        case "ai_session_list":
          return native({ action: "aiSession", method: "list", ...input });
        case "ai_session_commit":
          return native({ action: "aiSession", method: "commit", leaseId, input: input.input });
        case "ai_session_stage_open":
          return native({ action: "aiStage", method: "open", ...input });
        case "ai_session_stage_write":
          return native({ action: "aiStage", method: "write", ...input });
        case "ai_session_stage_finish":
          return native({ action: "aiStage", method: "finish", ...input });
        default:
          throw new Error(`unexpected AI command ${command}`);
      }
    };
    const network = scriptedFetch(
      "openai-completions",
      Array.from({ length: 24 }, (_, index) => ({ text: `移动真实回复-${index}` }))
    );
    let modelGate: Promise<void> | undefined,
      releaseModel: (() => void) | undefined,
      modelWaiting = false;
    vi.spyOn(mobileNative, "createModelFetch").mockImplementation(async () => ({
      config: {
        llmProviders: [
          {
            id: "sync-validation",
            name: "同步验证",
            api: "openai-completions",
            baseUrl: "https://validation.invalid/v1",
            models: [
              {
                id: "validation-model",
                input: ["text", "image"],
                reasoning: false,
                contextWindow: 1000000,
                maxTokens: 1000,
              },
            ],
          },
        ],
        llmUsageSettings: {},
      },
      fetch: async (...args) => {
        if (modelGate) {
          modelWaiting = true;
          await modelGate;
        }
        return network.fetch(...args);
      },
      dispose: async () => undefined,
    }));
    let service = new MobileAiService();
    mobileHost.service = service;
    cleanup.push(async () => {
      await releaseChatLibrary("library");
      await service.lifecycle.dispose();
      mobileHost.service = undefined;
      mobileHost.invoke = undefined;
    });
    const runtime = await WasmReplicaRuntime.create();
    const endpointOptions = {
      policies,
      codecs: mobileReplicaCodecs,
      storeOptions: mainReplicaStoreOptions(policies, { content: mobileContentReplicaProjection }),
    };
    let mobile = await createMobileReplicaEndpoint(
      scope,
      endpointOptions,
      () => undefined,
      transport,
      { runtime }
    );
    cleanup.push(() => mobile.close());
    let sessions = mobilePdfSessionSync(
      scope,
      () => undefined,
      transport,
      undefined,
      reference => resources.resolve(reference)
    );
    let resources = new MobileReplicaResources(
      scope,
      mobile.endpoint,
      provider,
      () => undefined,
      transport
    );
    let mobileSync = new AutomaticReplicaSync(
      mobile.endpoint,
      provider,
      SCHEMA_REVISION,
      60000,
      async (_check, context) => {
        const progress = await resources.sync(undefined, context);
        await sessions.capture();
        await sessions.receive(progress.failed);
        return progress;
      }
    );
    mobileSync.configure({ ...mobileSync.configuration, resourceDownloadMode: "idle-prefetch" });
    cleanup.push(() => mobileSync.stop());
    const desktopSource = (side: typeof desktop) =>
      side.db.prepare("SELECT source_id FROM library_identity").pluck().get() as string;
    const received = new Map<typeof desktop, Map<string, string>>(),
      captured = new Map<typeof desktop, Map<string, string>>();
    const captureDesktop = (side: typeof desktop) => {
      let cache = captured.get(side);
      if (!cache) captured.set(side, (cache = new Map()));
      host.directory = side.directory;
      return captureMediaSessionLogs(
        side.db,
        {
          source: desktopSource(side),
          files: side.files,
          directory: join(side.directory, "staging"),
          localPath: reference => (isAbsolute(reference) ? reference : null),
          download: async () => {
            throw new Error("validation has no external source");
          },
          read: async reference => {
            const bytes = await readSessionResource(side.files, reference, () => undefined);
            if (!bytes) throw new Error("session original missing");
            return bytes;
          },
          check: () => undefined,
        },
        cache
      );
    };
    const receiveDesktop = (side: typeof desktop) => {
      let cache = received.get(side);
      if (!cache) received.set(side, (cache = new Map()));
      host.directory = side.directory;
      return receiveMediaSessionLogs(side.db, {
        source: desktopSource(side),
        read: reference => readSessionResource(side.files, reference, () => undefined),
        install: async (path, before, after, current) =>
          installSessionProjection(path, before, after, current),
        check: () => undefined,
        cache,
      });
    };
    const sessionFile = (side: typeof desktop) => {
      host.directory = side.directory;
      const directory = chatSessionDirOfDb(side.db);
      if (!directory) throw new Error("session directory missing");
      return join(
        directory,
        side.db
          .prepare("SELECT session_file FROM chat_session WHERE id='conversation'")
          .pluck()
          .get() as string
      );
    };
    const flush = async () => {
      for (let page = 0; page < 64; page++) {
        await captureDesktop(desktop);
        try {
          await mobileSync.flush();
        } catch (error) {
          if (
            corruptedDownloads !== 1 ||
            control.corrupt ||
            !(error instanceof Error) ||
            !error.message.includes("REPLICA_RESOURCES_INVALID:")
          )
            throw error;
          continue;
        }
        await desktop.sync.flush();
        await receiveDesktop(desktop);
        await oracle.sync.flush();
        await receiveDesktop(oracle);
        if (
          mobileSync.status.resources?.pending === 0 &&
          desktop.sync.status.resources?.pending === 0 &&
          oracle.sync.status.resources?.pending === 0 &&
          Number(raw.prepare("SELECT count(*) FROM replica_capture_batches").pluck().get()) === 0 &&
          [desktop, oracle].every(
            side =>
              JSON.stringify(
                side.db.prepare("SELECT id,material FROM chat_session_records ORDER BY id").all()
              ) ===
              JSON.stringify(
                raw.prepare("SELECT id,material FROM chat_session_records ORDER BY id").all()
              )
          )
        )
          return;
      }
      throw new Error("mobile chat resources and capture did not drain");
    };
    const model = { providerId: "sync-validation", modelId: "validation-model" };
    await createChat("library", "conversation", model);
    expect(await sendMessage("conversation", "共同输入")).toBe(true);
    await service.runs.waitForIdle();
    await mobileSync.start();
    await desktop.sync.start();
    await oracle.sync.start();
    await flush();
    const input: { actor: string; round: number; text: string; image?: string }[] = [];
    const mobileFile = () =>
      join(
        seed.directory,
        "sessions/library",
        raw
          .prepare("SELECT session_file FROM chat_session WHERE id='conversation'")
          .pluck()
          .get() as string
      );
    const image =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jZQAAAABJRU5ErkJggg==";
    control.offline = true;
    for (let round = 0; round < 12; round++) {
      const text = `移动实际输入-${round}` + (round === 4 ? "长输入🙂".repeat(16000) : "");
      expect(
        await sendMessage("conversation", { text, images: round % 3 === 0 ? [image] : [] })
      ).toBe(true);
      await service.runs.waitForIdle();
      expect(useChatStore.getState().chats.conversation.error).toBeNull();
      input.push({ actor: "mobile", round, text, ...(round % 3 === 0 ? { image } : {}) });
      const sdk = SessionManager.open(sessionFile(desktop)),
        other = `桌面离线输入-${round}` + (round === 0 ? "长输入🙂".repeat(16000) : "");
      sdk.appendMessage({ role: "user", content: other, timestamp: 100 + round });
      input.push({ actor: "desktop", round, text: other });
      if (round % 4 === 0) {
        const records = raw
            .prepare("SELECT id,material FROM chat_session_records ORDER BY id")
            .all(),
          original = readFileSync(mobileFile());
        await native({
          action: "unmanaged",
          sql: "CREATE TEMP TABLE chat_commit_parent(id INTEGER PRIMARY KEY);CREATE TEMP TABLE chat_commit_child(parent INTEGER REFERENCES chat_commit_parent(id) DEFERRABLE INITIALLY DEFERRED);CREATE TEMP TRIGGER fail_chat_commit AFTER INSERT ON main.chat_session_records BEGIN INSERT INTO chat_commit_child VALUES(-1);END",
        });
        await expect(sessions.capture()).rejects.toThrow("FOREIGN KEY constraint failed");
        expect(
          raw.prepare("SELECT id,material FROM chat_session_records ORDER BY id").all()
        ).toEqual(records);
        expect(readFileSync(mobileFile())).toEqual(original);
        await native({
          action: "unmanaged",
          sql: "DROP TRIGGER fail_chat_commit;DROP TABLE chat_commit_child;DROP TABLE chat_commit_parent",
        });
        failedCommits++;
      }
      await sessions.capture();
      await captureDesktop(desktop);
    }
    const prefixes = [readFileSync(mobileFile()), readFileSync(sessionFile(desktop))];
    await expect(mobileSync.flush()).rejects.toThrow("mobile chat provider 503");
    control.offline = false;
    control.lose = true;
    await expect(mobileSync.flush()).rejects.toThrow("mobile chat acknowledgement lost");
    await desktop.sync.flush();
    control.corrupt = true;
    let rejectedCorruption = false;
    for (let page = 0; page < 64 && control.corrupt; page++) {
      const original = readFileSync(mobileFile());
      try {
        await mobileSync.flush();
      } catch (error) {
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toContain("REPLICA_RESOURCES_INVALID:");
        expect(control.corrupt).toBe(false);
        expect(readFileSync(mobileFile())).toEqual(original);
        rejectedCorruption = true;
      }
    }
    expect(rejectedCorruption).toBe(true);
    expect(corruptedDownloads).toBe(1);
    await flush();
    for (const frames of [await mobile.endpoint.frames(), desktop.store.frames()])
      for (const frame of [...frames].reverse())
        for (let duplicate = 0; duplicate < 2; duplicate++) {
          await mobile.endpoint.receive(frame);
          await desktop.store.receive(frame);
          await oracle.store.receive(frame);
        }
    await flush();
    await refreshChatLibrary("library", () => undefined);
    for (const [index, projected] of [
      readFileSync(mobileFile()),
      readFileSync(sessionFile(desktop)),
    ].entries())
      expect(projected.subarray(0, prefixes[index].length)).toEqual(prefixes[index]);
    modelGate = new Promise<void>(resolve => {
      releaseModel = resolve;
    });
    expect(await sendMessage("conversation", "运行中的移动输入")).toBe(true);
    await vi.waitFor(() => expect(modelWaiting).toBe(true));
    const activeRun = useChatStore.getState().chats.conversation.runId;
    expect(typeof activeRun).toBe("string");
    const activeFile = readFileSync(mobileFile());
    SessionManager.open(sessionFile(desktop)).appendMessage({
      role: "user",
      content: "运行期间的远端输入",
      timestamp: 1000,
    });
    input.push(
      { actor: "mobile", round: 12, text: "运行中的移动输入" },
      { actor: "desktop", round: 12, text: "运行期间的远端输入" }
    );
    try {
      await captureDesktop(desktop);
      await desktop.sync.flush();
      await mobileSync.flush();
      await refreshChatLibrary("library", () => undefined);
      expect(readFileSync(mobileFile())).toEqual(activeFile);
      expect(useChatStore.getState().chats.conversation.runId).toBe(activeRun);
    } finally {
      modelGate = undefined;
      releaseModel?.();
    }
    await service.runs.waitForIdle();
    await flush();
    const rows = raw.prepare("SELECT id,material FROM chat_session_records ORDER BY id").all();
    for (const side of [desktop, oracle])
      expect(
        side.db.prepare("SELECT id,material FROM chat_session_records ORDER BY id").all()
      ).toEqual(rows);
    const beforeCold = {
      events: raw.prepare("SELECT id,payload FROM replica_events ORDER BY id").all(),
      outbox: raw.prepare("SELECT event_id FROM replica_outbox ORDER BY event_id").all(),
    };
    await releaseChatLibrary("library");
    await service.lifecycle.dispose();
    await mobileSync.stop();
    await mobile.close();
    await port.close();
    port = nativeResourcePort(seed.directory, join(root, "native-reopen.log"), {
      test: "database::capture::tests::native_capture_ports",
      environment: { TAU_NATIVE_CAPTURE_DB: file },
      marker: "TAU_NATIVE_CAPTURE_REPLY:",
      executable: mobileNativeExecutable,
    });
    service = new MobileAiService();
    mobileHost.service = service;
    mobile = await createMobileReplicaEndpoint(scope, endpointOptions, () => undefined, transport, {
      runtime,
    });
    resources = new MobileReplicaResources(
      scope,
      mobile.endpoint,
      provider,
      () => undefined,
      transport
    );
    sessions = mobilePdfSessionSync(
      scope,
      () => undefined,
      transport,
      undefined,
      reference => resources.resolve(reference)
    );
    mobileSync = new AutomaticReplicaSync(
      mobile.endpoint,
      provider,
      SCHEMA_REVISION,
      60000,
      async (_check, context) => {
        const progress = await resources.sync(undefined, context);
        await sessions.capture();
        await sessions.receive(progress.failed);
        return progress;
      }
    );
    mobileSync.configure({ ...mobileSync.configuration, resourceDownloadMode: "idle-prefetch" });
    puts.length = 0;
    await mobileSync.start();
    await flush();
    expect(puts).toEqual([]);
    expect(raw.prepare("SELECT id,payload FROM replica_events ORDER BY id").all()).toEqual(
      beforeCold.events
    );
    expect(raw.prepare("SELECT event_id FROM replica_outbox ORDER BY event_id").all()).toEqual(
      beforeCold.outbox
    );
    await openChat("library", "conversation", model);
    expect(await sendMessage("conversation", "冷重开后的移动实际输入")).toBe(true);
    await service.runs.waitForIdle();
    await flush();
    const allFiles = [mobileFile(), sessionFile(desktop), sessionFile(oracle)];
    for (const path of allFiles) {
      const messages = SessionManager.open(path)
        .getEntries()
        .flatMap(entry =>
          entry.type === "message" && entry.message.role === "user" ? [entry.message.content] : []
        );
      const texts = messages.map(content =>
        typeof content === "string"
          ? content
          : content
              .filter(part => part.type === "text")
              .map(part => part.text)
              .join("")
      );
      expect(texts.sort()).toEqual(
        ["共同输入", ...input.map(item => item.text), "冷重开后的移动实际输入"].sort()
      );
      const images = messages.flatMap(content =>
        typeof content === "string" ? [] : content.filter(part => part.type === "image")
      );
      expect(images).toHaveLength(input.filter(item => item.image).length);
      for (const part of images) expect(part.data).toBe(image.split(",")[1]);
    }
    writeFileSync(join(root, "inputs.json"), JSON.stringify(input, null, 2));
    writeFileSync(
      join(root, "summary.json"),
      JSON.stringify(
        {
          passed: true,
          root,
          native: file,
          desktop: join(desktop.directory, "main.db"),
          oracle: join(oracle.directory, "main.db"),
          rounds: 12,
          failedCommits,
          corruptedDownloads,
          sessionFiles: allFiles,
          actualChatController: true,
          actualMobileAiService: true,
          actualRustStore: true,
          nativeExecutable: mobileNativeExecutable,
          nativeBuildLog: mobileNativeBuildLog,
          wasmPlanning: true,
          coldPutRequests: 0,
          fullTwelveRoundRealLibraryAcceptance: false,
        },
        null,
        2
      )
    );
    console.info("TAU_MOBILE_CHAT_SESSION_PRESSURE", JSON.stringify({ directory: root }));
  },
  180000
);

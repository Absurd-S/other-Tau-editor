// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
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
    const { peer } = contentResourceFixture(host, cleanup, false, true),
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
    const capture = (side: Peer) => {
      let cache = captureCaches.get(side);
      if (!cache) captureCaches.set(side, (cache = new Map()));
      return captureMediaSessionLogs(
        side.db,
        {
          source: source(side),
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
    const receive = (side: Peer) => {
      let cache = receiveCaches.get(side);
      if (!cache) receiveCaches.set(side, (cache = new Map()));
      return receiveMediaSessionLogs(side.db, {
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
    const published = await verifyPublishedFrames(
      reopened.db,
      actual,
      `${reopened.sync.dataRoot}events/`
    );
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

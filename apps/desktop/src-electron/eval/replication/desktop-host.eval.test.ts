// @vitest-environment node
import Database from "better-sqlite3";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
vi.mock("electron");
vi.mock("../../main/modules/video-note-index-queue");
import * as Y from "yjs";
import { createInitialNodeDocument } from "@tau/collaboration";
import { prepareContentContract } from "@tau/db-schema/content-contracts";
import {
  noteValidationPolicies,
  validateNoteConnection,
} from "../../main/modules/database-replication/content-validation";
import MAIN_SQL from "@tau/db-schema/schema/main.sql?raw";
import type { TableDefinition, TablePolicy } from "@tau/db-schema/replication";
import { DesktopReplicaHost } from "../../main/modules/database-replication/host";
import {
  startLocalReplicaRelay,
  LoopbackReplicaProvider,
} from "../../main/modules/database-replication/local-relay";
import type { DatabaseReplicaNotice } from "../../../shared/database-reads";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const databases: Database.Database[] = [],
  hosts: DesktopReplicaHost[] = [],
  relays: Awaited<ReturnType<typeof startLocalReplicaRelay>>[] = [];
// 实际正文组合的冷模块转换属于集成夹具准备，业务阶段仍由宿主自动装配。
beforeAll(async () => {
  await import("../../main/modules/database-replication/main-storage");
});
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close("data.db");
  for (const relay of relays.splice(0)) await relay.close();
  for (const db of databases.splice(0)) if (db.open) db.close();
});
function database() {
  const db = new Database(":memory:");
  db.exec(MAIN_SQL);
  databases.push(db);
  return db;
}
const policies = (catalog: readonly TableDefinition[]): Record<string, TablePolicy> =>
  Object.fromEntries(
    catalog.map(table => [table.name, table.name === "home_panel_layout" ? {} : { scope: "local" }])
  );

it("正式宿主接管原连接，普通业务写入自动传输，接收通知携带稳定连接身份", async () => {
  const relay = await startLocalReplicaRelay({ database: ":memory:" });
  relays.push(relay);
  const source = database(),
    target = database(),
    notices: DatabaseReplicaNotice[] = [];
  const left = new DesktopReplicaHost(() => undefined),
    right = new DesktopReplicaHost(notice => notices.push(notice));
  hosts.push(left, right);
  for (const [host, actor, join] of [
    [left, "a", false],
    [right, "b", true],
  ] as const)
    host.register("data.db", {
      configuration: { source: "host", epoch: "epoch", actor },
      schemaRevision: 1,
      join,
      provider: async () => new LoopbackReplicaProvider(relay.url, relay.token),
      policies,
    });
  const a = await left.open("data.db", source, { databaseName: "data.db", connectionId: "left" });
  await left.start("data.db");
  const b = await right.open("data.db", target, { databaseName: "data.db", connectionId: "right" });
  await right.start("data.db");
  a.prepare("INSERT INTO home_panel_layout VALUES('replica',0,0,1)").run();
  await vi.waitFor(() =>
    expect(b.prepare("SELECT panel_id FROM home_panel_layout").pluck().get()).toBe("replica")
  );
  expect(
    notices.some(
      notice =>
        notice.databaseName === "data.db" &&
        notice.connectionId === "right" &&
        notice.tables.includes("home_panel_layout")
    )
  ).toBe(true);
  expect(source.open && target.open).toBe(true);
  await left.close("data.db");
  expect(source.open).toBe(false);
});

it("普通主库未通过范围门禁时不创建提供方，不登记复制状态或替换连接", async () => {
  const db = database(),
    host = new DesktopReplicaHost(() => undefined);
  hosts.push(host);
  host.register("data.db", {
    configuration: { source: "host", epoch: "epoch", actor: "a" },
    schemaRevision: 1,
    join: false,
    provider: async () => {
      throw new Error("provider must not be reached");
    },
  });
  await expect(
    host.open("data.db", db, { databaseName: "data.db", connectionId: "original" })
  ).rejects.toThrow("尚未满足增量同步条件");
  expect(db.prepare("SELECT count(*) FROM replica_state").pluck().get()).toBe(0);
  expect(db.open).toBe(true);
});

it("提供方读取尚未返回时本机连接已可写，网络期间不持有业务事务", async () => {
  const relay = await startLocalReplicaRelay({ database: ":memory:" });
  relays.push(relay);
  const db = database(),
    host = new DesktopReplicaHost(() => undefined);
  hosts.push(host);
  let release: () => void = () => {
    throw new Error("传输门尚未建立");
  };
  const paused = new Promise<void>(resolve => {
    release = resolve;
  });
  let reading = false;
  const provider = new LoopbackReplicaProvider(relay.url, relay.token),
    list = provider.list.bind(provider);
  provider.list = async (...args) => {
    reading = true;
    await paused;
    return list(...args);
  };
  host.register("data.db", {
    configuration: { source: "slow-host", epoch: "epoch", actor: "a" },
    schemaRevision: 1,
    join: false,
    provider: async () => provider,
    policies,
  });
  const managed = await host.open("data.db", db, {
    databaseName: "data.db",
    connectionId: "ready-before-network",
  });
  const start = host.start("data.db");
  try {
    await vi.waitFor(() => expect(reading).toBe(true));
    expect(db.inTransaction).toBe(false);
    managed.prepare("INSERT INTO home_panel_layout VALUES('local-during-network',0,0,1)").run();
    expect(managed.prepare("SELECT panel_id FROM home_panel_layout").pluck().get()).toBe(
      "local-during-network"
    );
    expect(managed.prepare("SELECT count(*) FROM replica_outbox").pluck().get()).toBe(1);
  } finally {
    release();
    await start;
  }
});

it("离线连接失败仍可在原库编辑并持久重开，重新连接后只发布真实增量并接续推送", async () => {
  const directory = resolve("../../output/replica-business/offline-host", randomUUID());
  mkdirSync(directory, { recursive: true });
  const file = join(directory, "main.db"),
    source = new Database(file);
  source.exec(MAIN_SQL);
  source.exec("INSERT INTO home_panel_layout VALUES('original-a',0,0,1),('original-b',0,1,1)");
  databases.push(source);
  const relay = await startLocalReplicaRelay({ database: join(directory, "relay.db") });
  relays.push(relay);
  let online = false,
    attempts = 0,
    pushes = 0,
    cursorReads = 0;
  const connect = async () => {
    attempts++;
    if (!online) throw new Error("provider connection offline");
    const actual = new LoopbackReplicaProvider(relay.url, relay.token);
    const watch = actual.watch.bind(actual),
      changes = actual.changes.bind(actual);
    actual.watch = (prefix, changed) =>
      watch(prefix, () => {
        pushes++;
        changed();
      });
    actual.changes = (...args) => {
      cursorReads++;
      return changes(...args);
    };
    return actual;
  };
  const registration = {
    configuration: { source: "offline-host", epoch: "epoch", actor: "source" },
    schemaRevision: 1,
    join: false,
    provider: connect,
    policies,
  };
  const first = new DesktopReplicaHost(() => undefined);
  hosts.push(first);
  first.register("data.db", registration);
  const initial = await first.open("data.db", source, {
    databaseName: "data.db",
    connectionId: "first",
  });
  expect(attempts).toBe(0);
  await expect(first.start("data.db")).rejects.toThrow("provider connection offline");
  expect(first.status("data.db").phase).toBe("error");
  expect(source.open).toBe(true);
  expect(source.inTransaction).toBe(false);
  initial
    .prepare("INSERT INTO home_panel_layout VALUES('offline-a',0,2,1),('offline-b',0,3,1)")
    .run();
  const originalEvents = source.prepare("SELECT id,payload FROM replica_events ORDER BY id").all();
  expect(originalEvents).toHaveLength(1);
  const protectedKeys = new Set(
    source
      .prepare(
        "SELECT global_key FROM replica_identity WHERE table_name='home_panel_layout' AND local_key IN (?,?)"
      )
      .pluck()
      .all(
        JSON.stringify([{ kind: "text", value: "original-a" }]),
        JSON.stringify([{ kind: "text", value: "original-b" }])
      ) as string[]
  );
  expect(protectedKeys.size).toBe(2);
  await source.backup(join(directory, "before-close.db"));
  await first.close("data.db");
  expect(source.open).toBe(false);
  const reopened = new Database(file),
    restored = new DesktopReplicaHost(() => undefined);
  databases.push(reopened);
  hosts.push(restored);
  restored.register("data.db", registration);
  const attemptsBeforeOpen = attempts;
  const local = await restored.open("data.db", reopened, {
    databaseName: "data.db",
    connectionId: "reopened",
  });
  expect(attempts).toBe(attemptsBeforeOpen);
  expect(reopened.prepare("SELECT id,payload FROM replica_events ORDER BY id").all()).toEqual(
    originalEvents
  );
  await expect(restored.start("data.db")).rejects.toThrow("provider connection offline");
  local.prepare("INSERT INTO home_panel_layout VALUES('after-reopen',0,4,1)").run();
  online = true;
  await restored.start("data.db");
  const target = database(),
    right = new DesktopReplicaHost(() => undefined);
  hosts.push(right);
  right.register("data.db", {
    ...registration,
    configuration: { ...registration.configuration, actor: "target" },
    join: true,
  });
  const received = await right.open("data.db", target, {
    databaseName: "data.db",
    connectionId: "target",
  });
  await right.start("data.db");
  await vi.waitFor(() => {
    expect(
      received.prepare("SELECT panel_id FROM home_panel_layout ORDER BY panel_id").pluck().all()
    ).toEqual(["after-reopen", "offline-a", "offline-b", "original-a", "original-b"]);
    expect(pushes).toBeGreaterThan(0);
    expect(cursorReads).toBeGreaterThan(0);
  });
  const events = reopened.prepare("SELECT id,payload FROM replica_events ORDER BY id").all() as {
    id: string;
    payload: Buffer;
  }[];
  expect(events).toHaveLength(2);
  expect(events[0]).toEqual(originalEvents[0]);
  for (const event of events)
    for (const mutation of JSON.parse(event.payload.toString()).mutations)
      expect(protectedKeys.has(mutation.row.key)).toBe(false);
  await reopened.backup(join(directory, "final-source.db"));
  await target.backup(join(directory, "final-target.db"));
  writeFileSync(
    join(directory, "summary.json"),
    JSON.stringify(
      {
        directory,
        events: events.length,
        rows: 5,
        pushes,
        cursorReads,
        constructionOnly: true,
        fullObjectiveComplete: false,
      },
      null,
      2
    )
  );
});

it("首次加入期间关闭会取消连接并排空迟到提供方，不安装基线或留下后台会话", async () => {
  const db = database(),
    host = new DesktopReplicaHost(() => undefined);
  hosts.push(host);
  let reached!: () => void, release!: () => void;
  const connecting = new Promise<void>(resolve => {
      reached = resolve;
    }),
    held = new Promise<void>(resolve => {
      release = resolve;
    });
  let closed = 0,
    aborted = false;
  host.register("data.db", {
    configuration: { source: "canceled-join", epoch: "epoch", actor: "target" },
    schemaRevision: 1,
    join: true,
    policies,
    provider: async signal => {
      reached();
      await held;
      aborted = signal.aborted;
      return {
        get: async () => {
          throw new Error("closed join must not read");
        },
        list: async () => {
          throw new Error("closed join must not list");
        },
        putImmutable: async () => {
          throw new Error("closed join must not publish");
        },
        close: async () => {
          closed++;
        },
      };
    },
  });
  const opening = host.open("data.db", db, { databaseName: "data.db", connectionId: "joining" });
  const rejected = expect(opening).rejects.toMatchObject({ name: "AbortError" });
  await connecting;
  let finished = false;
  const closing = host.close("data.db").then(() => {
    finished = true;
  });
  await Promise.resolve();
  expect(finished).toBe(false);
  expect(db.prepare("SELECT * FROM replica_state").all()).toEqual([]);
  release();
  await Promise.all([rejected, closing, host.close("data.db")]);
  expect(aborted).toBe(true);
  expect(closed).toBe(1);
  expect(db.prepare("SELECT * FROM replica_state").all()).toEqual([]);
  expect(host.status("data.db").phase).toBe("stopped");
});

it("正文存储声明自动装配发布和接收投影，普通登记无需手选底层能力", async () => {
  const relay = await startLocalReplicaRelay({ database: ":memory:" });
  relays.push(relay);
  const source = database(),
    target = database();
  const left = new DesktopReplicaHost(() => undefined),
    right = new DesktopReplicaHost(() => undefined);
  hosts.push(left, right);
  for (const [host, actor, join] of [
    [left, "a", false],
    [right, "b", true],
  ] as const)
    host.register("data.db", {
      configuration: { source: "content-host", epoch: "epoch", actor },
      schemaRevision: 1,
      join,
      provider: async () => new LoopbackReplicaProvider(relay.url, relay.token),
      policies: noteValidationPolicies,
      validateConnection: db => validateNoteConnection(db, join),
    });
  const db = await left.open("data.db", source, {
    databaseName: "data.db",
    connectionId: "source",
  });
  await left.start("data.db");
  const received = await right.open("data.db", target, {
    databaseName: "data.db",
    connectionId: "target",
  });
  await right.start("data.db");
  const paragraph = await prepareContentContract("host.paragraph", {
    type: "paragraph",
    dataVersion: 1,
    kind: "block",
    isVoid: false,
  });
  const doc = await createInitialNodeDocument(
    {
      sourceId: String(db.prepare("SELECT source_id FROM library_identity").pluck().get()),
      documentId: "host-document",
      revision: "initial",
    },
    {
      title: "",
      bannerBg: "",
      bannerPosition: "center",
      content: [
        {
          type: "paragraph",
          collabId: "p",
          tauContract: paragraph.id,
          children: [{ text: "自动装配正文" }],
        },
      ],
    },
    { [paragraph.id]: paragraph.contract }
  );
  try {
    db.transaction(() => {
      const id = db
        .prepare(
          "INSERT INTO contents(create_time,update_time,content,count,ref_count)VALUES(1,1,'[]',0,1)"
        )
        .run().lastInsertRowid;
      db.prepare(
        "INSERT INTO content_documents(content_id,document_id,format_version,contract_ids,revision)VALUES(?, 'host-document',4,'[]','')"
      ).run(id);
      db.prepare(
        "INSERT INTO cards(create_time,update_time,tags,content_id,is_top)VALUES(1,1,'[]',?,0)"
      ).run(id);
      db.prepare("INSERT INTO content_document_states VALUES(?,'','',?)").run(
        id,
        Buffer.from(Y.encodeStateAsUpdate(doc))
      );
    })();
    await vi.waitFor(() => {
      const content = received.prepare("SELECT content FROM content_snapshots").pluck().get();
      expect(
        typeof content === "string" ? JSON.parse(content)[0]?.children[0]?.text : undefined
      ).toBe("自动装配正文");
    });
    expect(received.prepare("SELECT ref_count FROM content_snapshots").pluck().get()).toBe(1);
    expect(source.open && target.open).toBe(true);
  } finally {
    doc.destroy();
  }
});

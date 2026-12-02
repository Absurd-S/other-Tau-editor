import Database from "better-sqlite3";
import { afterEach, expect, it, vi } from "vitest";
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

const databases: Database.Database[] = [],
  hosts: DesktopReplicaHost[] = [],
  relays: Awaited<ReturnType<typeof startLocalReplicaRelay>>[] = [];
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

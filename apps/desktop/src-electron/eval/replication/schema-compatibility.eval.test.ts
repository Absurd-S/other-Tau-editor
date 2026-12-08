import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import { expect, it } from "vitest";
import {
  assertReplicaProtocolEpoch,
  classifyReplicaSchemaChange,
  compileReplicationProfile,
  type TablePolicy,
} from "@tau/db-schema/replication";
import { readReplicationCatalog } from "@tau/database-replication/catalog";

async function profile(sql: string, policy: TablePolicy = {}) {
  const db = new Database(":memory:").defaultSafeIntegers();
  try {
    db.exec(sql);
    const catalog = readReplicationCatalog(db);
    return await compileReplicationProfile(
      catalog,
      catalog.some(table => table.name === "entries") ? { entries: policy } : {},
      async bytes => createHash("sha256").update(bytes).digest("hex")
    );
  } finally {
    db.close();
  }
}
const base =
  "CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL DEFAULT '')";

it("新增可空列、常量默认值列和独立表不切断既有版本的轨道", async () => {
  const old = await profile(base);
  const next = await profile(
    base.replace(")", ", extra BLOB, CamelCase TEXT, rank INTEGER NOT NULL DEFAULT 7)") +
      ";CREATE TABLE details(id TEXT PRIMARY KEY NOT NULL, payload BLOB)"
  );
  expect(classifyReplicaSchemaChange(old, next)).toEqual({ kind: "additive", reasons: [] });
  expect(
    assertReplicaProtocolEpoch(
      { protocolEpoch: 1, profile: old },
      { protocolEpoch: 1, profile: next }
    ).kind
  ).toBe("additive");
});

it.each([
  base.replace("title TEXT", "title BLOB"),
  base.replace("title TEXT NOT NULL DEFAULT ''", "title TEXT"),
  base.replace(")", ", extra TEXT DEFAULT CURRENT_TIMESTAMP)"),
  base.replace(")", ", extra TEXT NOT NULL)"),
  base.replace(")", ", extra TEXT CHECK(extra != 'bad'))"),
  base.replace(")", ", UNIQUE(title))"),
  base.replace(")", ", extra TEXT, CHECK(title != extra))"),
  "CREATE TABLE renamed(id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT)",
])("不能将改变旧约束或无法补齐的新增列当作纯加法：%s", async sql => {
  const old = await profile(base),
    next = await profile(sql);
  expect(classifyReplicaSchemaChange(old, next).kind).toBe("breaking");
  expect(() =>
    assertReplicaProtocolEpoch(
      { protocolEpoch: 1, profile: old },
      { protocolEpoch: 1, profile: next }
    )
  ).toThrow("REPLICA_PROTOCOL_EPOCH_REQUIRED");
  expect(
    assertReplicaProtocolEpoch(
      { protocolEpoch: 1, profile: old },
      { protocolEpoch: 2, profile: next }
    ).kind
  ).toBe("breaking");
});

it.each<TablePolicy>([
  { codecs: { title: "other@1" } },
  { appendOnly: true },
  { unique: [["title"]] },
  { atomicGroups: [["title", "extra"]] },
  { columnScopes: { title: "local" } },
])("声明语义变化即使DDL是加法也需要独立协议代次", async policy => {
  const sql = base.replace(")", ", extra TEXT)");
  const old = await profile(sql),
    next = await profile(sql, policy);
  expect(classifyReplicaSchemaChange(old, next).kind).toBe("breaking");
});

it("仅调整SQL的引号、列顺序和常量括号不造成伪破坏", async () => {
  const old = await profile(base);
  const next = await profile(
    'CREATE TABLE "entries"("title" TEXT DEFAULT (\'\') NOT NULL, "id" INTEGER PRIMARY KEY AUTOINCREMENT)'
  );
  expect(classifyReplicaSchemaChange(old, next).kind).toBe("unchanged");
});

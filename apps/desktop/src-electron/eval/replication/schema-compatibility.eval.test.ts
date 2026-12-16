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

it("增加索引时允许触发器跨平台换行，但保留 SQL 字符串中的换行语义", async () => {
  const trigger = (newline: string, literal: string) =>
    `${base};CREATE TRIGGER notify AFTER INSERT ON entries BEGIN${newline}SELECT '${literal}'; END`;
  const policy = { triggerRoles: { notify: "notification" as const } };
  const old = await profile(trigger("\n", "a\nb"), policy);
  const withIndex = (literal: string) =>
    profile(trigger("\r\n", literal) + ";CREATE INDEX by_title ON entries(title)", policy);
  expect(classifyReplicaSchemaChange(old, await withIndex("a\nb")).kind).toBe("additive");
  expect(classifyReplicaSchemaChange(old, await withIndex("a\r\nb")).kind).toBe("breaking");
});

it("可选引用只向新增表扩展，旧目标改绑仍需新代次", async () => {
  const sql =
    "CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT, target INTEGER)";
  const reference = {
    columns: ["target"],
    targetTable: "entries",
    targetColumns: ["id"],
    discriminator: "kind",
    required: false,
    variants: { entry: "entries" },
  };
  const old = await profile(sql, { references: [reference] });
  const withBooks = sql + ";CREATE TABLE books(id INTEGER PRIMARY KEY AUTOINCREMENT)";
  expect(
    classifyReplicaSchemaChange(
      old,
      await profile(withBooks, {
        references: [{ ...reference, variants: { entry: "entries", book: "books" } }],
      })
    ).kind
  ).toBe("additive");
  const changes: Record<string, string>[] = [
    { entry: "books", book: "books" },
    { entry: "entries", alias: "entries" },
  ];
  for (const variants of changes)
    expect(
      classifyReplicaSchemaChange(
        old,
        await profile(withBooks, {
          references: [{ ...reference, targetTable: variants.entry, variants }],
        })
      ).kind
    ).toBe("breaking");
  expect(
    classifyReplicaSchemaChange(
      old,
      await profile(sql.replace(")", ", cache TEXT)"), {
        references: [reference],
        columnScopes: { cache: "projection" },
      })
    ).kind
  ).toBe("additive");
});

it("新增可选 codec 引用目录不改写旧绑定，旧引用的必需性与目标仍受保护", async () => {
  const policy: TablePolicy = {
    codecs: { title: "json@1" },
    codecReferences: { title: [{ targetTable: "entries", required: false }] },
  };
  const sql = base + ";CREATE TABLE targets(id INTEGER PRIMARY KEY AUTOINCREMENT)";
  const old = await profile(sql, policy);
  const optional = {
    ...policy,
    codecReferences: {
      title: [...policy.codecReferences!.title, { targetTable: "targets", required: false }],
    },
  };
  expect(classifyReplicaSchemaChange(old, await profile(sql, optional)).kind).toBe("additive");
  const next = {
    ...policy,
    codecReferences: {
      title: [...policy.codecReferences!.title, { targetTable: "entries", required: true }],
    },
  };
  expect(classifyReplicaSchemaChange(old, await profile(sql, next)).kind).toBe("breaking");
});

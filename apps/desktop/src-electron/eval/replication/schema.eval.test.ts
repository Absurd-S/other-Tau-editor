import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import { expect, it } from "vitest";
import {
  compileReplicationProfile,
  decodeReplicaEvent,
  encodeReplicaCheckpoint,
  encodeReplicaEvent,
  type ReplicaCheckpoint,
  type TablePolicy,
} from "@tau/db-schema/replication";
import { standardReplicaCodecs } from "@tau/collaboration/replication";
import { prepareReplicaProfileUpgrade } from "@tau/database-replication/profile-upgrade";
import {
  auditMainReplicationCatalog,
  requireMainReplicationPolicies,
  assertMainReplicationRelease,
  MainReplicationNotReady,
} from "@tau/db-schema/main-replication";
import mainSchema from "@tau/db-schema/schema/main.sql?raw";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { ReplicaStore } from "@tau/database-replication/store";
import { retainedReferenceCount } from "@tau/database-replication/main/retained-references";

const digest = async (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const fresh =
  "CREATE TABLE records(id INTEGER PRIMARY KEY AUTOINCREMENT,label TEXT NOT NULL DEFAULT 'VALUE',rating REAL DEFAULT 0.5,UNIQUE(label),CHECK(rating>=0))";
const migrated =
  'CREATE TABLE "records"("rating" REAL DEFAULT (0.5), "label" TEXT DEFAULT \'VALUE\' NOT NULL, "id" INTEGER PRIMARY KEY AUTOINCREMENT, CHECK("rating">=0), UNIQUE("label"))';

it("普通新表通过持有引用声明参与计数，移动与回滚遵循实际行关系且声明进入结构指纹", async () => {
  const db = new Database(":memory:");
  db.exec(
    "CREATE TABLE bodies(id INTEGER PRIMARY KEY AUTOINCREMENT);CREATE TABLE future_feature(id INTEGER PRIMARY KEY AUTOINCREMENT,body INTEGER REFERENCES bodies(id));CREATE TABLE lookups(id INTEGER PRIMARY KEY AUTOINCREMENT,body INTEGER REFERENCES bodies(id));INSERT INTO bodies VALUES(1),(2);INSERT INTO future_feature(body)VALUES(1),(1),(2);INSERT INTO lookups(body)VALUES(1)"
  );
  try {
    const catalog = readReplicationCatalog(db);
    const plain = await compileReplicationProfile(catalog, {}, digest);
    const profile = await compileReplicationProfile(
      catalog,
      {
        future_feature: {
          references: [
            { columns: ["body"], targetTable: "bodies", targetColumns: ["id"], retains: true },
          ],
        },
      },
      digest
    );
    expect(profile.hash).not.toBe(plain.hash);
    const count = retainedReferenceCount(db, profile, "bodies");
    expect([count(1), count(2)]).toEqual([2, 1]);
    expect(() =>
      db.transaction(() => {
        db.exec("UPDATE future_feature SET body=2 WHERE id=1");
        expect([count(1), count(2)]).toEqual([1, 2]);
        throw new Error("rollback-owner-move");
      })()
    ).toThrow("rollback-owner-move");
    expect([count(1), count(2)]).toEqual([2, 1]);
    db.exec("UPDATE future_feature SET body=2 WHERE id=1;DELETE FROM future_feature WHERE id=2");
    expect([count(1), count(2)]).toEqual([0, 2]);
    await expect(
      compileReplicationProfile(
        catalog,
        {
          future_feature: {
            columnScopes: { body: "local" },
            references: [
              { columns: ["body"], targetTable: "bodies", targetColumns: ["id"], retains: true },
            ],
          },
        },
        digest
      )
    ).rejects.toThrow("持有引用不能只在本机");
  } finally {
    db.close();
  }
});

it("单表声明之外的全局总验收仍独立阻止普通启用", () => {
  let failure: unknown;
  try {
    assertMainReplicationRelease();
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(MainReplicationNotReady);
  if (!(failure instanceof MainReplicationNotReady)) throw new Error("release gate missing");
  expect(failure.issues.every(issue => issue.code === "release-gate" && issue.table === "*")).toBe(
    true
  );
  expect(failure.issues.length).toBeGreaterThan(0);
});

it("新增但未分类的主库表明确阻止启用，不把部分资料声明当作全部覆盖", () => {
  const database = new Database(":memory:");
  try {
    database.exec(mainSchema);
    const catalog = readReplicationCatalog(database),
      baseline = auditMainReplicationCatalog(catalog);
    expect(catalog.length).toBeGreaterThan(0);
    expect(baseline.classified).toBeGreaterThan(0);
    expect(baseline.total).toBe(catalog.length);
    database.exec(
      "CREATE TABLE unreviewed_probe(id INTEGER PRIMARY KEY AUTOINCREMENT,payload TEXT)"
    );
    const current = readReplicationCatalog(database),
      audit = auditMainReplicationCatalog(current);
    expect(
      audit.issues.some(
        issue => issue.table === "unreviewed_probe" && issue.code === "unclassified"
      )
    ).toBe(true);
    let failure: unknown;
    try {
      requireMainReplicationPolicies(current);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(MainReplicationNotReady);
    if (!(failure instanceof MainReplicationNotReady)) throw new Error("readiness error missing");
    expect(failure.issues).toEqual(audit.issues);
  } finally {
    database.close();
  }
});

it("声明对应的实际表消失或扫描为空时不能默默通过", () => {
  const database = new Database(":memory:");
  try {
    database.exec(mainSchema);
    const catalog = readReplicationCatalog(database),
      audit = auditMainReplicationCatalog(catalog);
    const removed = Object.keys(audit.policies)[0];
    if (!removed) throw new Error("declaration scan empty");
    const without = auditMainReplicationCatalog(catalog.filter(table => table.name !== removed));
    expect(
      without.issues.some(issue => issue.table === removed && issue.code === "missing-table")
    ).toBe(true);
    expect(() => auditMainReplicationCatalog([])).toThrow();
  } finally {
    database.close();
  }
});
async function profile(sql: string) {
  const database = new Database(":memory:");
  try {
    database.exec(sql);
    return await compileReplicationProfile(readReplicationCatalog(database), {}, digest);
  } finally {
    database.close();
  }
}

it("唯一关系声明参与指纹，重复列、未知列和本机列拒绝准入", async () => {
  const database = new Database(":memory:");
  database.exec("CREATE TABLE records(id INTEGER PRIMARY KEY AUTOINCREMENT,a TEXT,b TEXT)");
  try {
    const catalog = readReplicationCatalog(database),
      base = await compileReplicationProfile(catalog, {}, digest);
    const unique = await compileReplicationProfile(
      catalog,
      { records: { unique: [["a", "b"]] } },
      digest
    );
    expect(unique.hash).not.toBe(base.hash);
    expect(
      (await compileReplicationProfile(catalog, { records: { unique: [["b", "a"]] } }, digest)).hash
    ).toBe(unique.hash);
    for (const columns of [[], ["a", "a"], ["missing"]])
      await expect(
        compileReplicationProfile(catalog, { records: { unique: [columns] } }, digest)
      ).rejects.toThrow("唯一约束");
    await expect(
      compileReplicationProfile(
        catalog,
        { records: { unique: [["a"]], columnScopes: { a: "local" } } },
        digest
      )
    ).rejects.toThrow("唯一约束");
  } finally {
    database.close();
  }
});

it("迁移产生的引号、列顺序和约束书写顺序不阻止同结构资料加入，物理列顺序仍正确", async () => {
  const leftDriver = new ReplicaDriver({}),
    rightDriver = new ReplicaDriver({});
  leftDriver.db.exec(migrated);
  rightDriver.db.exec(fresh);
  leftDriver.db.prepare("INSERT INTO records(label,rating)VALUES('已有数据',1.25)").run();
  const configuration = { source: "same-source", epoch: "same-epoch" };
  const left = await ReplicaStore.open(leftDriver, { ...configuration, actor: "left" });
  let right: ReplicaStore | undefined;
  try {
    right = await ReplicaStore.open(
      rightDriver,
      { ...configuration, actor: "right" },
      {},
      left.checkpointSource()
    );
    expect(right.profile.hash).toBe(left.profile.hash);
    expect(rightDriver.db.prepare("SELECT label,rating FROM records").all()).toEqual([
      { label: "已有数据", rating: 1.25 },
    ]);
    left.write(database => database.prepare("UPDATE records SET rating=2.5").run());
    for (const frame of left.frames()) await right.receive(frame);
    right.reconcile();
    expect(rightDriver.db.prepare("SELECT rating FROM records").pluck().get()).toBe(2.5);
  } finally {
    left.close();
    if (right) right.close();
    else rightDriver.close();
  }
});

it.each([
  ["CHECK 边界", fresh.replace("rating>=0", "rating>=1")],
  ["默认值", fresh.replace("DEFAULT 0.5", "DEFAULT 0.75")],
  ["字符串大小写", fresh.replace("'VALUE'", "'value'")],
  ["唯一约束", fresh.replace(",UNIQUE(label)", "")],
  ["CHECK 内的 NULL 条件", fresh.replace("CHECK(rating>=0)", "CHECK(label IS NOT NULL)")],
])("真实的%s变化必须改变复制指纹", async (_name, changed) => {
  expect((await profile(changed)).hash).not.toBe((await profile(fresh)).hash);
});

it("catalog 使用普通数字或大整数读取时得到相同约束，依附实体的整数主键按非空自然键准入", async () => {
  const database = new Database(":memory:");
  try {
    database.exec(
      "CREATE TABLE parent(id INTEGER PRIMARY KEY AUTOINCREMENT); CREATE TABLE child(parent_id INTEGER PRIMARY KEY REFERENCES parent(id),value TEXT)"
    );
    const regular = readReplicationCatalog(database);
    database.defaultSafeIntegers();
    const precise = readReplicationCatalog(database);
    const policy = { child: { identity: "natural" as const } };
    const explicit = await compileReplicationProfile(regular, policy, digest);
    expect((await compileReplicationProfile(regular, {}, digest)).hash).toBe(explicit.hash);
    expect((await compileReplicationProfile(precise, {}, digest)).hash).toBe(explicit.hash);
    database.exec("CREATE TABLE independent(id INTEGER PRIMARY KEY,label TEXT)");
    await expect(
      compileReplicationProfile(readReplicationCatalog(database), {}, digest)
    ).rejects.toThrow("复制分配器未声明: independent");
  } finally {
    database.close();
  }
});

it("异步摘要期间调用方修改声明不会改写已编译profile的原定义", async () => {
  const db = new Database(":memory:");
  db.exec(fresh);
  try {
    const policies: Record<string, TablePolicy> = { records: {} };
    const profile = await compileReplicationProfile(
      readReplicationCatalog(db),
      policies,
      async bytes => {
        policies.records = { scope: "local" };
        return digest(bytes);
      }
    );
    if (!profile.definition) throw new Error("编译缺少原定义");
    const recovered = await compileReplicationProfile(
      profile.definition.catalog,
      profile.definition.policies,
      digest
    );
    expect(recovered.hash).toBe(profile.hash);
  } finally {
    db.close();
  }
});

it("旧事件升级派生视图保留计数贡献、引用与删除，新端编辑和旧端离线队列可无损合并", async () => {
  const sql =
    "CREATE TABLE records(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT NOT NULL,visits INTEGER NOT NULL DEFAULT 0,parent INTEGER REFERENCES records(id))";
  const nextSql = sql.replace(
    /\)$/,
    ",note TEXT NOT NULL DEFAULT 'fresh',score INTEGER NOT NULL DEFAULT '42')"
  );
  const policies = { records: { codecs: { visits: "counter@1" } } };
  const nextPolicies = { records: { codecs: { visits: "counter@1", score: "counter@1" } } };
  const configuration = { source: "upgrade-events", epoch: "epoch" };
  const stores: ReplicaStore[] = [];
  const open = async (
    schema: string,
    actor: string,
    checkpoint?: ReplicaCheckpoint,
    rules: Record<string, TablePolicy> = policies
  ) => {
    const driver = new ReplicaDriver({});
    driver.db.exec(schema);
    if (!checkpoint)
      driver.db.exec(
        "INSERT INTO records(title,visits,parent)VALUES('seed',10,NULL),('deleted',0,1)"
      );
    const store = await ReplicaStore.open(
      driver,
      { ...configuration, actor },
      rules,
      checkpoint,
      undefined,
      standardReplicaCodecs
    );
    stores.push(store);
    return store;
  };
  try {
    const oldA = await open(sql, "a");
    const checkpoint = oldA.checkpoint();
    const oldB = await open(sql, "b", checkpoint);
    oldA.write(db => db.exec("UPDATE records SET visits=visits+3 WHERE parent IS NULL"));
    const oldProfile = oldA.profile;
    const next = await profileWithPolicies(nextSql, nextPolicies);
    const upgrade = prepareReplicaProfileUpgrade(
      oldA.driver,
      oldProfile,
      next,
      standardReplicaCodecs
    );
    const baseline = Buffer.from(encodeReplicaCheckpoint(checkpoint));
    const upgradedCheckpoint = upgrade.checkpoint(baseline);
    const a = await open(nextSql, "a", upgradedCheckpoint, nextPolicies);
    for (const frame of oldA.frames())
      expect(await a.receive(encodeReplicaEvent(upgrade.event(frame, oldA.limits)))).toBe("known");
    a.reconcile();
    // 这里只验算转换后的历史；验算副本继续原来源序号，原位升级另由宿主提交。
    a.driver.db
      .prepare("UPDATE replica_state SET next_sequence=? WHERE id='main'")
      .run(
        oldA.driver.db
          .prepare("SELECT next_sequence FROM replica_state WHERE id='main'")
          .pluck()
          .get()
      );
    a.write(db =>
      db.exec("UPDATE records SET note='upgraded',visits=visits+5 WHERE parent IS NULL")
    );

    oldB.write(db =>
      db.exec(
        "UPDATE records SET title='offline',visits=visits+4 WHERE parent IS NULL;INSERT INTO records(title,visits,parent)SELECT 'offline-child',2,id FROM records WHERE parent IS NULL;DELETE FROM records WHERE title='deleted'"
      )
    );
    const raw = oldB.frames().map(frame => Buffer.from(frame));
    const queueBefore = oldB.driver.db.prepare("SELECT * FROM replica_outbox ORDER BY rowid").all();
    expect(queueBefore.length).toBeGreaterThan(0);
    const b = await open(nextSql, "b", upgradedCheckpoint, nextPolicies);
    for (const bytes of raw) {
      const event = decodeReplicaEvent(bytes, oldProfile, oldB.limits);
      const converted = upgrade.event(bytes, oldB.limits);
      expect({ ...converted, profile: event.profile, mutations: event.mutations }).toEqual(event);
      for (const [index, mutation] of event.mutations.entries()) {
        const result = converted.mutations[index];
        expect(result?.row).toEqual(mutation.row);
        if (mutation.kind === "delete") expect(result).toEqual(mutation);
        else if (result && result.kind !== "delete")
          for (const [id, value] of Object.entries(mutation.fields))
            expect(result.fields[id]).toEqual(value);
      }
      expect(await b.receive(encodeReplicaEvent(converted))).toBe("known");
    }
    b.reconcile();
    for (const frame of a.frames()) expect(await b.receive(frame)).toBe("known");
    for (const frame of b.frames()) expect(await a.receive(frame)).toBe("known");
    a.reconcile();
    b.reconcile();
    for (const store of [a, b]) {
      expect(
        store.driver.db
          .prepare("SELECT title,visits,note,score FROM records WHERE parent IS NULL")
          .get()
      ).toEqual({ title: "offline", visits: 22n, note: "upgraded", score: 42n });
      expect(
        store.driver.db
          .prepare("SELECT title,visits,note,score FROM records WHERE parent IS NOT NULL")
          .get()
      ).toEqual({ title: "offline-child", visits: 2n, note: "fresh", score: 42n });
      expect(
        store.driver.db
          .prepare("SELECT p.title FROM records c JOIN records p ON p.id=c.parent")
          .pluck()
          .all()
      ).toEqual(["offline"]);
      expect(
        store.driver.db.prepare("SELECT title FROM records WHERE title='deleted'").all()
      ).toEqual([]);
      expect(store.outcomes().every(outcome => outcome.status === "applied")).toBe(true);
    }
    expect(Buffer.from(encodeReplicaCheckpoint(checkpoint))).toEqual(baseline);
    expect(oldB.frames().map(frame => Buffer.from(frame))).toEqual(raw);
    expect(oldB.driver.db.prepare("SELECT * FROM replica_outbox ORDER BY rowid").all()).toEqual(
      queueBefore
    );
    const changed = await profileWithPolicies(sql, {
      records: { codecs: { visits: "max-integer@1" } },
    });
    expect(() =>
      prepareReplicaProfileUpgrade(oldA.driver, oldProfile, changed, standardReplicaCodecs)
    ).toThrow("REPLICA_PROFILE_MIGRATION_REQUIRED");
    const volatile = await profileWithPolicies(
      sql.replace(/\)$/, ",introduced TEXT DEFAULT CURRENT_TIMESTAMP)")
    );
    expect(() =>
      prepareReplicaProfileUpgrade(oldA.driver, oldProfile, volatile, standardReplicaCodecs)
    ).toThrow("非常量默认值");
    const local = await profileWithPolicies(sql, {
      records: {
        ...policies.records,
        columnScopes: { title: "local" },
        columnDefaults: { title: { kind: "text", value: "" } },
      },
    });
    expect(() =>
      prepareReplicaProfileUpgrade(oldA.driver, local, oldProfile, standardReplicaCodecs)
    ).toThrow("REPLICA_PROFILE_MIGRATION_REQUIRED");
    expect(oldB.frames().map(frame => Buffer.from(frame))).toEqual(raw);
  } finally {
    for (const store of stores) store.close();
  }
  async function profileWithPolicies(
    schema: string,
    rules: Record<string, TablePolicy> = policies
  ) {
    const db = new Database(":memory:");
    try {
      db.exec(schema);
      return await compileReplicationProfile(readReplicationCatalog(db), rules, digest);
    } finally {
      db.close();
    }
  }
});

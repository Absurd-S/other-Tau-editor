import { standardReplicaCodecs } from "@tau/collaboration/replication";
import { measureReplicaWork } from "@tau/database-replication/diagnostics";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import {
  CodecRowAdmissions,
  codecAdmissionChanges,
} from "@tau/database-replication/codec-admissions";
import { readBindings } from "@tau/database-replication/physical";
import type { ReplicaStore } from "@tau/database-replication/store";
import {
  canonicalJson,
  compileReplicationProfile,
  decodeReplicaEvent,
  encodeReplicaEvent,
  nativeValue,
  sqlValue,
  type ReplicaValueCodec,
} from "@tau/db-schema/replication";
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it } from "vitest";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { binding, exchange, peer, policies, visible } from "./fixture";

const stores: ReplicaStore[] = [];
const directories: string[] = [];

it.runIf(process.env.TAU_CODEC_REFERENCE_STRESS === "1")(
  "多轮顺扫超过缓存预算后仍复用稳定依据，原件改动撤销命中",
  async () => {
    const driver = new ReplicaDriver({ nativeBinding: binding });
    const { db } = driver;
    try {
      db.exec(`CREATE TABLE inputs(id TEXT PRIMARY KEY NOT NULL,value INTEGER NOT NULL);
      CREATE TABLE checks(id TEXT PRIMARY KEY NOT NULL,target TEXT NOT NULL,expected TEXT NOT NULL);
      INSERT INTO inputs VALUES('shared',1);
      WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n<1200)
      INSERT INTO checks SELECT printf('%02048d', n),'shared','1' FROM ids;`);
      const profile = await compileReplicationProfile(
        readReplicationCatalog(db),
        { checks: { codecs: { expected: "json-value@1" } } },
        async bytes => createHash("sha256").update(bytes).digest("hex")
      );
      let checks = 0;
      const rule: NonNullable<ReplicaValueCodec["rowValidation"]> = {
        cacheable: true,
        reads: ["inputs"],
        validate(row, read) {
          checks++;
          const value = read("inputs", [row.target])?.value;
          if (
            value?.kind !== "integer" ||
            row.expected?.kind !== "text" ||
            value.value !== row.expected.value
          )
            throw new Error("dependency changed");
        },
      };
      const admissions = new CodecRowAdmissions(db, profile, {
        "json-value@1": { ...standardReplicaCodecs["json-value@1"], rowValidation: rule },
      });
      const scan = () => {
        checks = 0;
        admissions.prepare()();
        return checks;
      };
      const cold = scan();
      const warm = scan();
      console.info("超额准入顺扫", { cold, warm });
      expect(cold).toBeGreaterThan(1000);
      expect(warm).toBeLessThan(cold);
      db.exec("INSERT INTO inputs SELECT id,1 FROM checks;UPDATE checks SET target=id");
      scan();
      const proof = admissions.coverage(admissions.snapshot());
      if (!proof) throw new Error("超额引用丢失未命中证明");
      admissions.restoreVerifiedImage(JSON.parse(JSON.stringify(proof)));
      const changed = (id: string) => [{ table: "inputs", key: [sqlValue(id)] }];
      checks = 0;
      db.exec("INSERT INTO inputs VALUES('unrelated',1)");
      admissions.prepare(changed("unrelated"))();
      expect(checks).toBe(0);
      const target = db
        .prepare("SELECT target FROM checks ORDER BY id DESC LIMIT 1")
        .pluck()
        .get() as string;
      const ranges = admissions.collectRanges(admissions.missingCoverage(), () => undefined);
      admissions.useRanges(structuredClone(ranges));
      const work = measureReplicaWork(db);
      db.prepare("UPDATE inputs SET value=2 WHERE id=?").run(target);
      expect(() => admissions.prepare(changed(target))).toThrow("dependency changed");
      const cost = work();
      console.info("补验证明命中", { rows: cost.admissionRows, scans: cost.fullOwnerScans });
      expect(cost.fullOwnerScans).toBe(0);
      expect(cost.admissionRows).toBeLessThan(cold / 4);
      expect(scan).toThrow("dependency changed");
      db.prepare("UPDATE inputs SET value=1 WHERE id=?").run(target);
      db.prepare("UPDATE checks SET target='unrelated' WHERE id=?").run(target);
      admissions.prepare([{ table: "checks", key: [sqlValue(target)] }])();
      db.exec("UPDATE inputs SET value=2 WHERE id='unrelated'");
      expect(() => admissions.prepare(changed("unrelated"))).toThrow("dependency changed");
    } finally {
      driver.close();
    }
  }
);

it("纯准入复用仍复核二进制与缺失依赖，回滚和替换校验器不能沿用旧依据", async () => {
  const driver = new ReplicaDriver({ nativeBinding: binding }),
    db = driver.db;
  try {
    db.exec(
      "CREATE TABLE originals(id TEXT PRIMARY KEY NOT NULL,bytes BLOB NOT NULL);CREATE TABLE receipts(id TEXT PRIMARY KEY NOT NULL,target TEXT NOT NULL,expected TEXT NOT NULL);INSERT INTO originals VALUES('source',X'0001');INSERT INTO receipts VALUES('receipt','source','\"0001\"')"
    );
    const profile = await compileReplicationProfile(
      readReplicationCatalog(db),
      { receipts: { codecs: { expected: "json-value@1" } } },
      async bytes => createHash("sha256").update(bytes).digest("hex")
    );
    const rule: NonNullable<ReplicaValueCodec["rowValidation"]> = {
      cacheable: true,
      reads: ["originals"],
      validate(row, read) {
        const original = read("originals", [row.target]),
          blocker = read("originals", [sqlValue("blocked")]);
        if (
          row.expected?.kind !== "text" ||
          original?.bytes.kind !== "blob" ||
          original.bytes.value !== JSON.parse(row.expected.value) ||
          blocker
        )
          throw new Error("原件或缺失依赖已经改变");
      },
    };
    const codecs = {
      "json-value@1": { ...standardReplicaCodecs["json-value@1"], rowValidation: rule },
    };
    const make = (validation = rule) =>
      new CodecRowAdmissions(
        db,
        profile,
        validation === rule
          ? codecs
          : {
              "json-value@1": {
                ...standardReplicaCodecs["json-value@1"],
                rowValidation: validation,
              },
            }
      );
    const admissions = make();
    admissions.prepare()();
    const equivalent = await compileReplicationProfile(
      readReplicationCatalog(db),
      { receipts: { codecs: { expected: "json-value@1" } } },
      async bytes => createHash("sha256").update(bytes).digest("hex")
    );
    const other = driver.fork(db.serialize());
    try {
      const isolated = new CodecRowAdmissions(other.db, equivalent, codecs);
      isolated.prepare()();
      other.db.exec("UPDATE originals SET bytes=X'0004' WHERE id='source'");
      expect(() => isolated.prepare([{ table: "originals", key: [sqlValue("source")] }])).toThrow(
        "原件或缺失依赖已经改变"
      );
      expect(() => new CodecRowAdmissions(other.db, equivalent, codecs).prepare()).toThrow(
        "原件或缺失依赖已经改变"
      );
      expect(() => admissions.prepare()()).not.toThrow();
    } finally {
      other.close();
    }
    expect(() => make().prepare()()).not.toThrow();
    expect(() =>
      db.transaction(() => {
        db.exec("UPDATE originals SET bytes=X'0002' WHERE id='source'");
        expect(() =>
          admissions.prepare([{ table: "originals", key: [sqlValue("source")] }])
        ).toThrow("原件或缺失依赖已经改变");
        expect(() => make().prepare()).toThrow("原件或缺失依赖已经改变");
        throw new Error("rollback");
      })()
    ).toThrow("rollback");
    expect(() => admissions.prepare()()).not.toThrow();
    // 重开已核验映像后，候选还没有读取索引，也必须发现原先缺失的依赖出现。
    const reopened = make();
    reopened.restoreVerifiedImage();
    reopened.prepare([])();
    const candidate = make();
    candidate.restore(reopened.snapshot());
    const cold = make();
    cold.restoreVerifiedImage(
      JSON.parse(JSON.stringify(admissions.coverage(admissions.snapshot())))
    );
    db.exec("INSERT INTO originals VALUES('another',X'0001');UPDATE receipts SET target='another'");
    cold.prepare([
      { table: "originals", key: [sqlValue("another")] },
      { table: "receipts", key: [sqlValue("receipt")] },
    ])();
    const resumed = make();
    const updated = cold.coverage(cold.snapshot());
    resumed.restoreVerifiedImage(updated);
    const damaged = make();
    damaged.restoreVerifiedImage([["receipts", ["invalid"]]]);
    db.exec("UPDATE originals SET bytes=X'0002' WHERE id='another'");
    for (const copy of [resumed, damaged])
      expect(() => copy.prepare([{ table: "originals", key: [sqlValue("another")] }])).toThrow(
        "原件或缺失依赖已经改变"
      );
    db.exec("UPDATE originals SET bytes=X'0001' WHERE id='another'");
    db.exec("INSERT INTO originals VALUES('blocked',X'00')");
    expect(() => resumed.prepare([{ table: "originals", key: [sqlValue("blocked")] }])).toThrow(
      "原件或缺失依赖已经改变"
    );
    expect(() => candidate.prepare([{ table: "originals", key: [sqlValue("blocked")] }])).toThrow(
      "原件或缺失依赖已经改变"
    );
    expect(() => admissions.prepare([{ table: "originals", key: [sqlValue("blocked")] }])).toThrow(
      "原件或缺失依赖已经改变"
    );
    db.exec("UPDATE receipts SET target='source';DELETE FROM originals WHERE id='another'");
    db.exec("DELETE FROM originals WHERE id='blocked';UPDATE receipts SET expected='\"0003\"'");
    expect(() => make().prepare()).toThrow("原件或缺失依赖已经改变");
    db.exec("UPDATE receipts SET expected='\"0001\"'");
    expect(() => make().prepare()()).not.toThrow();
    expect(() =>
      make({
        ...rule,
        validate() {
          throw new Error("新校验规则");
        },
      }).prepare()
    ).toThrow("新校验规则");
    expect(db.prepare("SELECT bytes FROM originals").pluck().get()).toEqual(Buffer.from([0, 1]));
  } finally {
    driver.close();
  }
});

it("已核验映像按主键类型补建依赖时，后续另一类型的同号目标仍须校验", async () => {
  const driver = new ReplicaDriver({ nativeBinding: binding });
  const db = driver.db;
  try {
    db.exec(`
      CREATE TABLE notes(id TEXT PRIMARY KEY NOT NULL);
      CREATE TABLE tasks(id TEXT PRIMARY KEY NOT NULL);
      CREATE TABLE links(kind TEXT NOT NULL,id TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(kind,id));
      INSERT INTO notes VALUES('one');
      INSERT INTO tasks VALUES('one');
      INSERT INTO links VALUES('note','one','{}'),('task','one','{}');
    `);
    const profile = await compileReplicationProfile(
      readReplicationCatalog(db),
      { links: { codecs: { data: "json-value@1" } } },
      async bytes => createHash("sha256").update(bytes).digest("hex")
    );
    const admissions = new CodecRowAdmissions(db, profile, {
      "json-value@1": {
        ...standardReplicaCodecs["json-value@1"],
        rowValidation: {
          reads: ["notes", "tasks"],
          cacheable: true,
          readVariants: { column: "kind", targets: { note: "notes", task: "tasks" } },
          validate(row, read) {
            const table = row.kind.kind === "text" && row.kind.value === "note" ? "notes" : "tasks";
            if (!read(table, [row.id])) throw new Error("引用目标缺失");
          },
        },
      },
    });
    admissions.restoreVerifiedImage();
    admissions.prepare([{ table: "notes", key: [sqlValue("one")] }])();
    db.exec("DELETE FROM tasks");
    expect(() => admissions.prepare([{ table: "tasks", key: [sqlValue("one")] }])).toThrow(
      "引用目标缺失"
    );
  } finally {
    driver.close();
  }
});

it("重开后正文小改可沿用插件出生证明，目标消失或同号重建仍拒绝旧引用", async () => {
  const driver = new ReplicaDriver({ nativeBinding: binding });
  const db = driver.db;
  try {
    db.exec(`
      CREATE TABLE notes(id TEXT PRIMARY KEY NOT NULL,created INTEGER NOT NULL,body TEXT NOT NULL);
      CREATE TABLE links(id TEXT PRIMARY KEY NOT NULL,birth TEXT NOT NULL);
      INSERT INTO notes VALUES('target',1,'before');
      INSERT INTO links VALUES('target','1');
    `);
    const profile = await compileReplicationProfile(
      readReplicationCatalog(db),
      { links: { codecs: { birth: "json-value@1" } } },
      async bytes => createHash("sha256").update(bytes).digest("hex")
    );
    const admissions = new CodecRowAdmissions(db, profile, {
      "json-value@1": {
        ...standardReplicaCodecs["json-value@1"],
        rowValidation: {
          reads: ["notes"],
          readColumns: ["created"],
          cacheable: true,
          validate(row, read) {
            const target = read("notes", [row.id]);
            if (
              !target ||
              target.created.kind !== "integer" ||
              target.created.value !== nativeValue(row.birth)
            )
              throw new Error("引用出生证明不符");
          },
        },
      },
    });
    admissions.prepare()();
    const update = (sql: string) =>
      db.transaction(() => {
        driver.start(["notes"]);
        try {
          db.exec(sql);
          return admissions.prepare(codecAdmissionChanges(profile, driver.inspect(driver.take())));
        } finally {
          driver.stop();
        }
      })()();
    admissions.restoreVerifiedImage();
    update("UPDATE notes SET body='after'");
    expect(() => update("UPDATE notes SET created=2")).toThrow("引用出生证明不符");
    expect(() => update("DELETE FROM notes")).toThrow("引用出生证明不符");
    expect(() => update("DELETE FROM notes;INSERT INTO notes VALUES('target',3,'other')")).toThrow(
      "引用出生证明不符"
    );
    expect(db.prepare("SELECT created,body FROM notes").get()).toEqual({
      created: 1n,
      body: "after",
    });
  } finally {
    driver.close();
  }
});

it("冷开后批量改写历史时，最后一批祖先变化仍会拒绝不匹配的未改写后继", async () => {
  const driver = new ReplicaDriver({ nativeBinding: binding });
  const db = driver.db;
  try {
    db.exec(`
      CREATE TABLE versions(id INTEGER PRIMARY KEY AUTOINCREMENT,doc TEXT NOT NULL,previous INTEGER,value TEXT NOT NULL);
      CREATE TABLE receipts(id INTEGER PRIMARY KEY AUTOINCREMENT,expected TEXT NOT NULL);
      WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<72)
      INSERT INTO versions SELECT i,'doc',CASE WHEN i>70 THEN i-1 END,'original' FROM seq;
      INSERT INTO receipts VALUES(72,'"original"');
    `);
    const profile = await compileReplicationProfile(
      readReplicationCatalog(db),
      { receipts: { codecs: { expected: "json-value@1" } } },
      async bytes => createHash("sha256").update(bytes).digest("hex")
    );
    const admissions = new CodecRowAdmissions(db, profile, {
      "json-value@1": {
        ...standardReplicaCodecs["json-value@1"],
        rowValidation: {
          reads: ["versions"],
          readChain: { partition: "doc", previous: "previous" },
          cacheable: true,
          validate(row, read) {
            const current = read("versions", [row.id]);
            const parent = current && read("versions", [current.previous]);
            const ancestor = parent && read("versions", [parent.previous]);
            if (
              row.expected.kind !== "text" ||
              ancestor?.value.kind !== "text" ||
              JSON.parse(row.expected.value) !== ancestor.value.value
            )
              throw new Error("历史祖先已经改变");
          },
        },
      },
    });
    admissions.prepare()();
    admissions.restoreVerifiedImage();
    const update = db.transaction(() => {
      db.exec("UPDATE versions SET value='changed' WHERE id<=70");
      admissions.prepare(
        Array.from({ length: 70 }, (_, index) => ({
          table: "versions",
          key: [sqlValue(BigInt(index + 1))],
        }))
      );
    });
    expect(update).toThrow("历史祖先已经改变");
    // 旧后继仍指向原主键。根据新分区反查会漏掉它。
    for (const sql of [
      "UPDATE versions SET doc='other', value='changed' WHERE id=70",
      "DELETE FROM versions WHERE id=70",
    ]) {
      expect(
        db.transaction(() => {
          db.exec(sql);
          admissions.prepare([{ table: "versions", key: [sqlValue(70n)] }]);
        })
      ).toThrow("历史祖先已经改变");
    }
    expect(db.prepare("SELECT value FROM versions WHERE id=70").pluck().get()).toBe("original");
  } finally {
    driver.close();
  }
});

it("未声明纯校验的规则每次读取当前外部条件，异步校验不能冒充事务内通过", async () => {
  const driver = new ReplicaDriver({ nativeBinding: binding }),
    db = driver.db;
  try {
    db.exec(
      "CREATE TABLE facts(id TEXT PRIMARY KEY NOT NULL,value TEXT NOT NULL);INSERT INTO facts VALUES('one','1')"
    );
    const profile = await compileReplicationProfile(
      readReplicationCatalog(db),
      { facts: { codecs: { value: "json-value@1" } } },
      async bytes => createHash("sha256").update(bytes).digest("hex")
    );
    let permitted = true;
    const rule: NonNullable<ReplicaValueCodec["rowValidation"]> = {
      reads: [],
      validate() {
        if (!permitted) throw new Error("当前不允许接纳");
      },
    };
    const codecs = {
      "json-value@1": { ...standardReplicaCodecs["json-value@1"], rowValidation: rule },
    };
    const make = (validation = rule) =>
      new CodecRowAdmissions(
        db,
        profile,
        validation === rule
          ? codecs
          : {
              "json-value@1": {
                ...standardReplicaCodecs["json-value@1"],
                rowValidation: validation,
              },
            }
      );
    const original = make();
    original.prepare()();
    permitted = false;
    expect(() => make().prepare()).toThrow("当前不允许接纳");
    expect(() => make({ reads: [], async validate() {} }).prepare()).toThrow(
      "存储类型校验必须同步完成"
    );
    expect(() =>
      make({
        reads: [],
        async validate() {
          throw new Error("late validation rejection");
        },
      }).prepare()
    ).toThrow("存储类型校验必须同步完成");
    await setImmediate();
  } finally {
    driver.close();
  }
});

it("候选耗尽本机编号后回滚预留，后续独立事务仍可使用剩余编号", async () => {
  const initial = await peer(undefined, ":memory:", "seed", {
    initialize: db => db.exec("INSERT INTO opaque(id,wide)VALUES(1,1)"),
  });
  stores.push(initial);
  const checkpoint = initial.checkpoint(),
    left = await peer(checkpoint, ":memory:", "a"),
    right = await peer(checkpoint, ":memory:", "z"),
    target = await peer(checkpoint);
  stores.push(left, right, target);
  left.write(db => db.exec("INSERT INTO opaque(wide)VALUES(11),(12)"));
  right.write(db => db.exec("INSERT INTO opaque(wide)VALUES(99)"));
  target.driver.db.exec("UPDATE sqlite_sequence SET seq=9223372036854775806 WHERE name='opaque'");
  for (const frame of [...left.frames(), ...right.frames()]) await target.receive(frame);
  target.reconcile();
  expect(target.outcomes().find(outcome => outcome.event === "a#1")?.status).toBe("conflict");
  expect(target.outcomes().find(outcome => outcome.event === "z#1")?.status).toBe("applied");
  expect(
    target.driver.db.prepare("SELECT wide FROM opaque WHERE id=9223372036854775807").pluck().get()
  ).toBe(99n);
  expect(target.driver.db.prepare("SELECT count(*) FROM opaque").pluck().get()).toBe(2n);
});

it("二进制规范编码往返保留每种字节，损坏或截断的十六进制明确拒绝", () => {
  const bytes = Uint8Array.from({ length: 256 }, (_, index) => index);
  expect(nativeValue(sqlValue(bytes))).toEqual(bytes);
  expect(nativeValue(sqlValue(new Uint8Array()))).toEqual(new Uint8Array());
  expect(() => nativeValue({ kind: "blob", value: "0g" })).toThrow();
  expect(() => nativeValue({ kind: "blob", value: "0" })).toThrow();
});

it("设备事务捕获与内部事实捕获可重叠，内部停止和保存点回滚不丢外层增量", () => {
  const source = new ReplicaDriver({}),
    target = new ReplicaDriver({});
  const schema =
    "CREATE TABLE facts(id INTEGER PRIMARY KEY,value TEXT);CREATE TABLE bookkeeping(id INTEGER PRIMARY KEY,value TEXT)";
  try {
    source.db.exec(schema);
    target.db.exec(schema);
    source.startDelta(["facts", "bookkeeping"]);
    source.start(["facts"]);
    source.db.transaction(() => {
      source.db.exec(
        "INSERT INTO facts VALUES(1,'提交事实');INSERT INTO bookkeeping VALUES(1,'第一次')"
      );
      expect(() =>
        source.db.transaction(() => {
          source.db.exec("INSERT INTO facts VALUES(2,'应回滚')");
          throw new Error("rollback");
        })()
      ).toThrow("rollback");
    })();
    expect(source.inspect(source.take()).map(row => row.table)).toEqual(["facts"]);
    source.stop();
    source.db.exec("UPDATE bookkeeping SET value='后续元数据'");
    const delta = source.takeDelta();
    source.stopDelta();
    target.db.transaction(() => target.applyVerified(delta, ["facts", "bookkeeping"]))();
    expect(target.db.prepare("SELECT * FROM facts").all()).toEqual([{ id: 1n, value: "提交事实" }]);
    expect(target.db.prepare("SELECT value FROM bookkeeping").pluck().get()).toBe("后续元数据");
    source.start(["facts"]);
    source.db.exec("UPDATE facts SET value='新事实'");
    expect(source.inspect(source.take())[0]?.operation).toBe("update");
    source.stop();
  } finally {
    source.close();
    target.close();
  }
});
async function create(checkpoint?: ReturnType<ReplicaStore["checkpoint"]>) {
  const store = await peer(checkpoint);
  stores.push(store);
  return store;
}
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

it("旧规划不能覆盖规划期间产生的本机修改", async () => {
  const left = await create(),
    right = await create(left.checkpoint());
  left.write(db => db.prepare("INSERT INTO notes(title,body)VALUES('源','原文')").run());
  const frame = left.frames()[0];
  if (!frame) throw new Error("缺少增量");
  await right.receive(frame);
  const old = right.prepare();
  right.write(db => db.prepare("INSERT INTO folders(title)VALUES('新本机数据')").run());
  expect(right.commit(old)).toBe("stale");
  expect(right.driver.db.prepare("SELECT title FROM folders").all()).toEqual([
    { title: "新本机数据" },
  ]);
});

it("较早序号携带更高时钟迟到时重新核验已有顺序，不把旧的时钟回退事件留为成功", async () => {
  const source = await create(),
    target = await create(source.checkpoint());
  source.write(db => db.prepare("INSERT INTO folders(title)VALUES('早序号')").run());
  source.write(db => db.prepare("INSERT INTO notes(title,body)VALUES('后序号','原文')").run());
  const [first, second] = source.frames();
  if (!first || !second) throw new Error("缺少时钟验证增量");
  await target.receive(second);
  target.reconcile();
  expect(target.driver.db.prepare("SELECT title FROM notes").all()).toEqual([{ title: "后序号" }]);
  const earlier = decodeReplicaEvent(first, source.profile, source.limits);
  await target.receive(encodeReplicaEvent({ ...earlier, clock: "3" }));
  target.reconcile();
  expect(target.driver.db.prepare("SELECT count(*) FROM notes").pluck().get()).toBe(0n);
  expect(target.driver.db.prepare("SELECT title FROM folders").all()).toEqual([
    { title: "早序号" },
  ]);
  const later = decodeReplicaEvent(second, source.profile, source.limits);
  expect(target.outcomes().find(outcome => outcome.event === later.id)?.status).toBe("conflict");
});

it("读取依赖包含已缓存语句，失败的读取作用域不会污染后续采集", async () => {
  const store = await create();
  store.write(db => db.prepare("INSERT INTO notes(title,body)VALUES('条目','正文')").run());
  const statement = store.driver.db.prepare("SELECT body FROM notes WHERE title=?");
  const first = store.driver.readTables(() => statement.get("条目"));
  expect(first.value).toEqual({ body: "正文" });
  expect(first.tables).toContain("main.notes");
  expect(() =>
    store.driver.readTables(() => {
      statement.get("条目");
      throw new Error("读取失败");
    })
  ).toThrow("读取失败");
  const next = store.driver.readTables(() =>
    store.driver.db.prepare("SELECT count(*) AS n FROM folders").get()
  );
  expect(next.tables).toContain("main.folders");
  expect(next.tables).not.toContain("main.notes");
});

it("一次补拉中已经创建又删除的行仍推进分配器，之后本机创建不复用其保留地址", async () => {
  const source = await create(),
    target = await create(source.checkpoint());
  source.write(db => db.prepare("INSERT INTO notes(title,body)VALUES('短暂存在','原文')").run());
  source.write(db => db.prepare("DELETE FROM notes").run());
  for (const frame of source.frames()) await target.receive(frame);
  target.reconcile();
  expect(visible(target)).toEqual([]);
  target.write(db => db.prepare("INSERT INTO notes(title,body)VALUES('随后新建','新文')").run());
  expect(target.driver.db.prepare("SELECT id FROM notes").pluck().get()).toBeGreaterThan(1n);
});

it.each(["当前连接", "独立连接"])("已核验的库仍保留并阻止覆盖来自%s的未受管写入", async origin => {
  const directory = mkdtempSync(join(tmpdir(), "tau-replica-guard-"));
  directories.push(directory);
  const filename = join(directory, "db.sqlite");
  const store = await peer(undefined, filename);
  stores.push(store);
  store.reconcile();
  const external =
    origin === "独立连接" ? new Database(filename, { nativeBinding: binding }) : undefined;
  try {
    (external ?? store.driver.db)
      .prepare("INSERT INTO notes(title,body)VALUES('外部写入','必须保留')")
      .run();
  } finally {
    external?.close();
  }
  expect(() => store.reconcile()).toThrow("未进入复制事务");
  expect(store.driver.db.prepare("SELECT body FROM notes").pluck().get()).toBe("必须保留");
  expect(store.frames()).toHaveLength(0);
});

it.each([
  "字段改变",
  "等长二进制变化",
  "二进制变为文本",
  "物理缺行",
  "多出原行",
  "身份别名抵消行数",
])("冷核验逐条保全并拒绝%s，不能只凭相同行数放行", async damage => {
  const store = await create();
  store.write(db => db.exec("INSERT INTO opaque(id,wide,bits)VALUES(1,7,x'4142'),(2,7,x'4142')"));
  store.reconcile();
  const events = store.frames();
  if (damage === "字段改变") store.driver.db.exec("UPDATE opaque SET wide=8 WHERE id=2");
  else if (damage === "等长二进制变化")
    store.driver.db.exec("UPDATE opaque SET bits=x'4143' WHERE id=2");
  else if (damage === "二进制变为文本")
    store.driver.db.exec("UPDATE opaque SET bits='AB' WHERE id=2");
  else if (damage === "物理缺行") store.driver.db.exec("DELETE FROM opaque WHERE id=2");
  else if (damage === "多出原行") store.driver.db.exec("INSERT INTO opaque(id,wide)VALUES(3,7)");
  else {
    const bindings = readBindings(store.driver.db).filter(
      binding => binding.ref.table === "opaque"
    );
    const first = bindings.find(
      binding => canonicalJson(binding.local) === canonicalJson([sqlValue(1n)])
    );
    const second = bindings.find(
      binding => canonicalJson(binding.local) === canonicalJson([sqlValue(2n)])
    );
    if (!first || !second) throw new Error("missing opaque identities");
    // 整数与REAL有不同规范字节，但SQLite将同值数字视作同一物理主键。
    const { ReplicaIdentities } = await import("@tau/database-replication/reference-storage");
    const { encodeStoredKey } = await import("@tau/database-replication/stored-values");
    store.driver.db
      .prepare("UPDATE replica_identity SET local_key=? WHERE row_key=?")
      .run(
        encodeStoredKey([{ kind: "real", value: 1 }]),
        new ReplicaIdentities(store.driver.db).key(second.ref)
      );
    store.driver.db.exec("DELETE FROM opaque WHERE id=2;INSERT INTO opaque(id,wide)VALUES(3,7)");
  }
  const original = store.driver.db.prepare("SELECT * FROM opaque ORDER BY id").all();
  expect(() => store.reconcile()).toThrow("未进入复制事务");
  expect(store.driver.db.prepare("SELECT * FROM opaque ORDER BY id").all()).toEqual(original);
  expect(store.frames()).toEqual(events);
});

it("相同事件身份的不同载荷整体隔离且依赖状态不受先到版本影响", async () => {
  const source = await create(),
    left = await create(source.checkpoint()),
    right = await create(source.checkpoint());
  source.write(db => db.prepare("INSERT INTO notes(title,body)VALUES('来源','原文')").run());
  source.write(db => db.prepare("UPDATE notes SET body='依赖修改'").run());
  const [creation, update] = source.frames();
  if (!creation || !update) throw new Error("缺少测试增量");
  const event = decodeReplicaEvent(creation, source.profile, source.limits),
    forged = encodeReplicaEvent({ ...event, clock: "100" });
  for (const frame of [creation, update, forged]) await left.receive(frame);
  for (const frame of [forged, update, creation]) await right.receive(frame);
  left.reconcile();
  right.reconcile();
  expect(visible(left)).toEqual([]);
  expect(visible(right)).toEqual([]);
  expect(left.outcomes()).toEqual(right.outcomes());
  expect(
    left
      .outcomes()
      .map(row => row.status)
      .sort()
  ).toEqual(["conflict", "waiting"]);
  expect(left.driver.db.prepare("SELECT count(*) AS n FROM replica_inbox").get()).toEqual({
    n: 3n,
  });
  const late = await create(source.checkpoint());
  await exchange(left, late);
  expect(visible(late)).toEqual([]);
  expect(late.outcomes()).toEqual(left.outcomes());
});

it("提交通知期间出现的未受管写入不能混入已核验水位", async () => {
  const source = await create(),
    target = await create(source.checkpoint());
  source.write(db => db.prepare("INSERT INTO folders(title)VALUES('远端提交')").run());
  const stop = target.onCommitted(change => {
    if (change.origin === "remote")
      target.driver.db.prepare("INSERT INTO notes(title,body)VALUES('回调写入','保留')").run();
  });
  await exchange(source, target);
  stop();
  expect(() => target.reconcile()).toThrow("未进入复制事务");
  expect(target.driver.db.prepare("SELECT body FROM notes").pluck().get()).toBe("保留");
});

it("不兼容结构的原字节保持耐久且不污染业务或事件账", async () => {
  const source = await create(),
    target = await create(source.checkpoint());
  source.write(db => db.prepare("INSERT INTO notes(title,body)VALUES('离线输入','原文')").run());
  const original = source.frames()[0];
  if (!original) throw new Error("缺少测试增量");
  const event = decodeReplicaEvent(original, source.profile, source.limits),
    future = encodeReplicaEvent({ ...event, profile: "f".repeat(64) });
  expect(await target.receive(future)).toBe("incompatible");
  target.reconcile();
  expect(target.frames()).toHaveLength(0);
  expect(visible(target)).toEqual([]);
  expect(
    target.driver.db
      .prepare("SELECT payload FROM replica_inbox WHERE status='incompatible'")
      .pluck()
      .get()
  ).toEqual(Buffer.from(future));
  await exchange(source, target);
  expect(visible(target)).toEqual(visible(source));
});

it("未参与重算的基线行仍参与唯一约束，较早删除迟到后重新接纳创建", async () => {
  const source = await peer(undefined, ":memory:", undefined, {
    initialize: db => {
      db.prepare("INSERT INTO folders(title)VALUES('基线占用')").run();
    },
  });
  stores.push(source);
  const target = await create(source.checkpoint());
  source.write(db => db.prepare("DELETE FROM folders").run());
  source.write(db => db.prepare("INSERT INTO folders(title)VALUES('基线占用')").run());
  const [deletion, creation] = source.frames();
  if (!deletion || !creation) throw new Error("缺少乱序增量");
  await target.receive(creation);
  target.reconcile();
  expect(target.outcomes().map(outcome => outcome.status)).toEqual(["conflict"]);
  expect(target.driver.db.prepare("SELECT title FROM folders").all()).toEqual([
    { title: "基线占用" },
  ]);
  await target.receive(deletion);
  target.reconcile();
  expect(target.outcomes().map(outcome => outcome.status)).toEqual(["applied", "applied"]);
  expect(visible(target)).toEqual(visible(source));
});

it("接收触发器意外改动未参与重算的事实时整个安装回滚并保留输入", async () => {
  const make = async (checkpoint?: ReturnType<ReplicaStore["checkpoint"]>) => {
    const store = await peer(checkpoint, ":memory:", undefined, {
      initialize: db => {
        db.exec(
          "CREATE TRIGGER unexpected_remote_fact AFTER INSERT ON notes WHEN tau_replica_mode()=1 BEGIN UPDATE folders SET title='意外覆盖'; END;"
        );
        if (!checkpoint) db.prepare("INSERT INTO folders(title)VALUES('基线保留')").run();
      },
      policies: {
        ...policies,
        notes: { ...policies.notes, triggerRoles: { unexpected_remote_fact: "fact" } },
      },
    });
    stores.push(store);
    return store;
  };
  const source = await make(),
    target = await make(source.checkpoint());
  source.write(db => db.prepare("INSERT INTO notes(title,body)VALUES('来源新增','正文')").run());
  const frame = source.frames()[0];
  if (!frame) throw new Error("缺少来源增量");
  await target.receive(frame);
  expect(() => target.reconcile()).toThrow("未计划的事实副作用");
  expect(target.driver.db.prepare("SELECT title FROM folders").all()).toEqual([
    { title: "基线保留" },
  ]);
  expect(target.driver.db.prepare("SELECT count(*) FROM notes").pluck().get()).toBe(0n);
  expect(target.frames()).toEqual([frame]);
});

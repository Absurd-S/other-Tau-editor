// @vitest-environment node
import { expect, it } from "vitest";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { ReplicaStore } from "@tau/database-replication/store";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { canonicalJson, REPLICA_METADATA } from "@tau/db-schema/replication";
import Database from "better-sqlite3";
import { createHash, randomUUID } from "node:crypto";
import {
  createReadStream,
  readFileSync,
  writeFileSync,
  mkdirSync,
  openSync,
  closeSync,
  readSync,
  writeSync,
  statSync,
} from "node:fs";
import { join, resolve, relative, isAbsolute } from "node:path";
import REPLICA_SQL from "@tau/db-schema/schema/main-replica.sql?raw";
import { standaloneImage } from "@tau/database-replication/physical";
import { applyVerifiedChanges } from "@tau/database-replication/changeset";
import { createReplicaChangesetFile } from "../../main/modules/database-replication/changeset-file";
import {
  REPLICA_STREAM_CHUNK_BYTES,
  type ReplicaChangesetRead,
  type ReplicaDriver as SharedReplicaDriver,
} from "@tau/database-replication/driver";

function changesetReader(parts: readonly Uint8Array[]): ReplicaChangesetRead {
  let part = 0,
    offset = 0,
    turn = 0;
  return capacity => {
    let current = parts[part];
    while (current && offset === current.length) {
      part++;
      offset = 0;
      current = parts[part];
    }
    if (!current) return new Uint8Array();
    const size = Math.min(capacity, 1 + ((turn++ * 4093) % 65521), current.length - offset);
    const bytes = current.subarray(offset, offset + size);
    offset += size;
    return bytes;
  };
}

it.runIf(!!process.env.TAU_REPLICA_STREAM_LIBRARY)(
  "真实完整规划库通过原生变化流导出、检查和事务接纳，来源原件保持只读",
  async () => {
    const input = process.env.TAU_REPLICA_STREAM_LIBRARY;
    if (!input) throw new Error("缺少授权全库规划见证");
    const witness = JSON.parse(readFileSync(input, "utf8")) as {
      root: string;
      baselineRows: number;
      sourceUnchanged: boolean;
      planningDatabaseBytes: number[];
    };
    const sourceFile = join(resolve(witness.root), "planning-0.db");
    const within = relative(resolve("../../output/replica-business"), sourceFile);
    if (!within || within === ".." || within.startsWith("../") || isAbsolute(within))
      throw new Error("来源不在授权隔离验收目录");
    if (
      !witness.sourceUnchanged ||
      witness.baselineRows < 600000 ||
      statSync(sourceFile).size !== witness.planningDatabaseBytes[0]
    )
      throw new Error("完整规划材料见证不符，来源保留");
    const sha = async (path: string) => {
      const hash = createHash("sha256");
      for await (const bytes of createReadStream(path)) hash.update(bytes);
      return hash.digest("hex");
    };
    const sourceHash = await sha(sourceFile);
    const root = resolve("../../output/replica-business/native-stream", randomUUID());
    mkdirSync(root, { recursive: true });
    const source = new ReplicaDriver(
      {},
      new Database(sourceFile, { readonly: true, fileMustExist: true })
    );
    const targetFile = join(root, "target.db"),
      target = new ReplicaDriver({}, targetFile);
    target.db.exec(REPLICA_SQL);
    const changesetFile = join(root, "baseline.changeset");
    const fd = openSync(changesetFile, "wx+", 0o600);
    const report: Record<string, unknown> = {
      passed: false,
      root,
      sourceFile,
      targetFile,
      rawStreamPortsOnly: true,
      fullBootstrapPassed: false,
      resourceOriginalsTransferred: false,
    };
    const started = performance.now();
    try {
      const configuration = JSON.parse(
        source.db.prepare("SELECT configuration FROM replica_capture_state").pluck().get() as string
      ) as { tables: string[] };
      const tables = [
        ...new Set([...configuration.tables, ...REPLICA_METADATA, "schema_meta"]),
      ].sort();
      report.tables = tables;
      report.baselineRows = Number(
        source.db.prepare("SELECT count(*) FROM replica_rows").pluck().get()
      );
      expect(report.baselineRows).toBe(witness.baselineRows);
      let changesetBytes = 0,
        chunks = 0,
        largestChunk = 0;
      const hash = createHash("sha256");
      source.writeDifference(standaloneImage(target.db.serialize()), tables, bytes => {
        for (let offset = 0; offset < bytes.length;) {
          const written = writeSync(fd, bytes, offset, bytes.length - offset);
          if (!written) throw new Error("全库变化流暂存中断");
          offset += written;
        }
        changesetBytes += bytes.length;
        chunks++;
        largestChunk = Math.max(largestChunk, bytes.length);
        hash.update(bytes);
      });
      const expected = hash.digest("hex");
      report.exportMs = performance.now() - started;
      report.changesetBytes = changesetBytes;
      report.chunks = chunks;
      report.largestChunk = largestChunk;
      expect(changesetBytes).toBe(statSync(changesetFile).size);
      const reader = () => {
        let offset = 0;
        const digest = createHash("sha256");
        return {
          read(capacity: number) {
            if (offset === changesetBytes) return new Uint8Array();
            const bytes = Buffer.alloc(Math.min(capacity, changesetBytes - offset));
            const received = readSync(fd, bytes, 0, bytes.length, offset);
            if (!received) throw new Error("全库变化流提前截断");
            offset += received;
            const value = bytes.subarray(0, received);
            digest.update(value);
            return value;
          },
          verify() {
            expect(offset).toBe(changesetBytes);
            expect(digest.digest("hex")).toBe(expected);
          },
        };
      };
      let count = 0;
      const inspection = reader(),
        inspecting = performance.now();
      const allowed = new Set(tables);
      source.visitChanges(inspection.read, row => {
        if (!allowed.has(row.table)) throw new Error("全库变化流越出核验范围");
        count++;
      });
      inspection.verify();
      report.inspectedRows = count;
      report.inspectMs = performance.now() - inspecting;
      const application = reader(),
        applying = performance.now();
      target.db.transaction(() => {
        target.db.pragma("defer_foreign_keys=ON");
        target.applyChanges(application.read);
        application.verify();
        expect(target.db.pragma("foreign_key_check")).toEqual([]);
      })();
      report.applyMs = performance.now() - applying;
      expect(Number(target.db.prepare("SELECT count(*) FROM replica_rows").pluck().get())).toBe(
        witness.baselineRows
      );
      report.passed = true;
    } catch (error) {
      report.failure = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      closeSync(fd);
      source.close();
      target.close();
      report.sourceUnchanged = (await sha(sourceFile)) === sourceHash;
      report.elapsedMs = performance.now() - started;
      report.peakRssKiB = process.resourceUsage().maxRSS;
      writeFileSync(join(root, "verification.json"), JSON.stringify(report, null, 2));
      expect(report.sourceUnchanged).toBe(true);
    }
  },
  900000
);

it("Node与WASM的变化流跨字节边界保留原SQL类型，读取和COMMIT失败回滚后可重新回放", async () => {
  const runtime = await WasmReplicaRuntime.create();
  const directory = resolve("../../output/replica-business/stream-verification", randomUUID());
  mkdirSync(directory, { recursive: true });
  const schema =
    "CREATE TABLE facts(id INTEGER PRIMARY KEY,label TEXT,bytes BLOB,wide INTEGER,real_value REAL);INSERT INTO facts VALUES(1,'before',x'00',1,1.25),(2,'removed',NULL,NULL,NULL);CREATE TABLE parent(id INTEGER PRIMARY KEY);CREATE TABLE deferred(id INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED)";
  const raw = (driver: SharedReplicaDriver) =>
    driver.db
      .prepare(
        "SELECT id,typeof(label),hex(CAST(label AS BLOB)),hex(bytes),wide,typeof(real_value),real_value FROM facts ORDER BY id"
      )
      .raw()
      .all();
  const payload = Buffer.alloc(REPLICA_STREAM_CHUNK_BYTES + 13);
  for (let index = 0; index < payload.length; index++) payload[index] = (index * 31) % 256;
  for (const sourceIsWasm of [false, true]) {
    const source = sourceIsWasm ? runtime.open() : new ReplicaDriver({});
    const target = sourceIsWasm ? new ReplicaDriver({}) : runtime.open();
    try {
      for (const driver of [source, target]) driver.db.exec(schema);
      const before = raw(target),
        image = target.db.serialize();
      source.start(["facts"]);
      source.startDelta(["facts"]);
      source.db.transaction(() => {
        source.db.exec(
          "UPDATE facts SET label=CAST(x'F08080' AS TEXT) WHERE id=1;DELETE FROM facts WHERE id=2"
        );
        source.db
          .prepare("INSERT INTO facts VALUES(3,?,?,?,?)")
          .run("中文\0😀", payload, 9223372036854775806n, -1.5);
      })();
      const ordinary: Uint8Array[] = [],
        delta: Uint8Array[] = [];
      const outputFailure = new Error("fixture output interrupted");
      expect(() =>
        source.writeChanges(() => {
          throw outputFailure;
        })
      ).toThrow(outputFailure);
      source.writeChanges(bytes => ordinary.push(bytes));
      source.writeDelta(bytes => delta.push(bytes));
      source.stop();
      source.stopDelta();
      const difference: Uint8Array[] = [];
      expect(() =>
        source.writeDifference(image, ["facts"], () => {
          throw outputFailure;
        })
      ).toThrow(outputFailure);
      source.writeDifference(image, ["facts"], bytes => difference.push(bytes));
      for (const parts of [ordinary, delta, difference]) {
        const changes: string[] = [];
        target.visitChanges(changesetReader(parts), row => {
          // 验证器需要在逐行检查时读取本机稳定绑定，迭代器不得占住业务连接。
          target.db.prepare("SELECT count(*) FROM facts").get();
          changes.push(row.operation);
          if (row.operation === "update")
            expect(Buffer.from(row.textBytes.newValues[1] ?? []).toString("hex")).toBe("f08080");
        });
        expect(changes.sort()).toEqual(["delete", "insert", "update"]);
      }
      const visitFailure = new Error("fixture visitor interrupted");
      expect(() =>
        target.visitChanges(changesetReader(delta), () => {
          throw visitFailure;
        })
      ).toThrow(visitFailure);
      const read = changesetReader(delta),
        inputFailure = new Error("fixture input interrupted");
      let readBytes = 0;
      expect(() =>
        target.db.transaction(() =>
          target.applyChanges(capacity => {
            const bytes = read(capacity);
            readBytes += bytes.length;
            if (readBytes > payload.length / 2) throw inputFailure;
            return bytes;
          })
        )()
      ).toThrow(inputFailure);
      expect(raw(target)).toEqual(before);
      expect(() =>
        target.db.transaction(() => {
          target.applyChanges(changesetReader(delta));
          target.db.exec("INSERT INTO deferred VALUES(999)");
        })()
      ).toThrow();
      expect(raw(target)).toEqual(before);
      expect(target.db.pragma("foreign_key_check")).toEqual([]);
      expect(() =>
        target.db.transaction(() => target.applyChanges(capacity => new Uint8Array(capacity + 1)))()
      ).toThrow();
      expect(raw(target)).toEqual(before);
      const spool = createReplicaChangesetFile(directory);
      try {
        for (const bytes of difference) spool.write(bytes);
        const sourceChanges = spool.seal();
        const apply = (changes = sourceChanges) =>
          applyVerifiedChanges(
            target,
            changes,
            ["facts", "parent"],
            () => createReplicaChangesetFile(directory),
            () => undefined
          );
        // 原生变化流接入正式bootstrap后仍须阻止触发器的意外写入与遍历间的材料损坏。
        target.db.exec(
          "CREATE TRIGGER rogue AFTER INSERT ON facts BEGIN INSERT INTO parent VALUES(NEW.id);END"
        );
        expect(() => target.db.transaction(() => apply())()).toThrow("未计划的事实副作用");
        expect(raw(target)).toEqual(before);
        expect(target.db.prepare("SELECT * FROM parent").all()).toEqual([]);
        target.db.exec("DROP TRIGGER rogue");
        let passes = 0;
        const damaged = {
          ...sourceChanges,
          read(offset: number, capacity: number) {
            if (offset === 0) passes++;
            const bytes = Uint8Array.from(sourceChanges.read(offset, capacity));
            if (passes === 2 && offset + bytes.length === sourceChanges.byteLength)
              bytes[bytes.length - 1] ^= 1;
            return bytes;
          },
        };
        expect(() => target.db.transaction(() => apply(damaged))()).toThrow();
        expect(passes).toBe(2);
        expect(raw(target)).toEqual(before);
        expect(() =>
          target.db.transaction(() => {
            apply();
            target.db.exec("INSERT INTO deferred VALUES(999)");
          })()
        ).toThrow();
        expect(raw(target)).toEqual(before);
        expect(
          target.db
            .prepare("SELECT name FROM temp.sqlite_schema WHERE name GLOB 'replica_effects_*'")
            .all()
        ).toEqual([]);
        target.db.transaction(() => apply())();
      } finally {
        spool.close();
      }
      expect(raw(target)).toEqual([
        [1n, "text", "F08080", "00", 1n, "real", 1.25],
        [
          3n,
          "text",
          "E4B8ADE6968700F09F9880",
          payload.toString("hex").toUpperCase(),
          9223372036854775806n,
          "real",
          -1.5,
        ],
      ]);
    } finally {
      source.close();
      target.close();
    }
  }
});

it("真实WASM的事务、类型、原始捕获和原生端口往返保留同一SQL观察", async () => {
  const runtime = await WasmReplicaRuntime.create(),
    wasm = runtime.open(),
    node = new ReplicaDriver({});
  const schema =
    "CREATE TABLE facts(id INTEGER PRIMARY KEY AUTOINCREMENT,label TEXT NOT NULL,bytes BLOB,wide INTEGER,real_value REAL,nullable TEXT);CREATE TABLE refs(id INTEGER PRIMARY KEY,owner INTEGER REFERENCES facts(id));";
  try {
    for (const driver of [node, wasm]) driver.db.exec(schema);
    wasm.start(["facts", "refs"]);
    wasm.db.transaction(() => {
      wasm.db
        .prepare("INSERT INTO facts(label,bytes,wide,real_value)VALUES(?,?,?,?)")
        .run("正文\0😀", Buffer.from([0, 255, 1]), 9007199254740993n, 1.25);
      wasm.db.prepare("INSERT INTO refs VALUES(1,1)").run();
      try {
        wasm.db.transaction(() => {
          wasm.db.prepare("UPDATE facts SET label='rolled back'").run();
          throw new Error("savepoint rollback");
        })();
      } catch {
        /* the outer accepted input remains */
      }
    })();
    const bytes = wasm.take();
    wasm.stop();
    expect(wasm.inspect(bytes)).toEqual(node.inspect(bytes));
    node.db.transaction(() => node.applyVerified(bytes, ["facts", "refs"]))();
    for (const table of ["facts", "refs"])
      expect(wasm.db.prepare(`SELECT * FROM ${table}`).all()).toEqual(
        node.db.prepare(`SELECT * FROM ${table}`).all()
      );
    for (const driver of [wasm, node]) {
      driver.db.exec("CREATE TABLE affinity_probe(value)");
      driver.db.prepare("INSERT INTO affinity_probe VALUES(?)").run(17);
    }
    expect(wasm.db.prepare("SELECT typeof(value) kind,value FROM affinity_probe").get()).toEqual(
      node.db.prepare("SELECT typeof(value) kind,value FROM affinity_probe").get()
    );
    const reopened = runtime.open(node.db.serialize());
    try {
      expect(reopened.db.prepare("SELECT * FROM facts").all()).toEqual(
        node.db.prepare("SELECT * FROM facts").all()
      );
    } finally {
      reopened.close();
    }
    const before = node.db.serialize();
    node.start(["facts"]);
    node.db.prepare("UPDATE facts SET label=?,nullable=? WHERE id=1").run("原生新增", "nullable");
    const delta = node.take();
    node.stop();
    wasm.db.transaction(() => wasm.applyVerified(delta, ["facts"]))();
    expect(wasm.db.prepare("SELECT * FROM facts").all()).toEqual(
      node.db.prepare("SELECT * FROM facts").all()
    );
    const difference = wasm.diff(before, ["facts"]);
    expect(node.inspect(difference)).toEqual(node.inspect(delta));
    const raw = runtime.open(),
      captured = new ReplicaDriver({});
    try {
      const contract =
        "CREATE TABLE fact(id INTEGER PRIMARY KEY);CREATE TABLE receipt(id INTEGER PRIMARY KEY,retired INTEGER);CREATE TRIGGER source_effect AFTER DELETE ON fact BEGIN UPDATE receipt SET retired=1 WHERE id=OLD.id;END;INSERT INTO fact VALUES(1);INSERT INTO receipt VALUES(1,0)";
      raw.db.exec(contract);
      captured.db.exec(contract);
      captured.start(["fact", "receipt"]);
      captured.db.prepare("DELETE FROM fact").run();
      const batch = captured.take();
      captured.stop();
      raw.db.transaction(() => raw.applyCaptured(batch))();
      expect(raw.db.prepare("SELECT retired FROM receipt").pluck().get()).toBe(1n);
      expect(() => raw.db.transaction(() => raw.applyCaptured(batch))()).toThrow();
      raw.db.exec(
        "INSERT INTO fact VALUES(2);INSERT INTO receipt VALUES(2,0);DELETE FROM fact WHERE id=2"
      );
      expect(raw.db.prepare("SELECT retired FROM receipt WHERE id=2").pluck().get()).toBe(1n);
    } finally {
      raw.close();
      captured.close();
    }
    const utf16 = new ReplicaDriver({});
    try {
      utf16.db.pragma("encoding='UTF-16le'");
      utf16.db.exec(
        "CREATE TABLE retained(id INTEGER PRIMARY KEY,label TEXT);INSERT INTO retained VALUES(1,'旧正文')"
      );
      expect(() => runtime.open(utf16.db.serialize())).toThrow("UTF-8");
      expect(utf16.db.prepare("SELECT label FROM retained").pluck().get()).toBe("旧正文");
    } finally {
      utf16.close();
    }
  } finally {
    node.close();
    wasm.close();
  }
});

it("WASM与Node共用复制引擎交换并发字段、乱序引用与删除并在映像重开后收敛", async () => {
  const runtime = await WasmReplicaRuntime.create(),
    driver = runtime.open();
  const schema =
    "CREATE TABLE facts(id INTEGER PRIMARY KEY AUTOINCREMENT,label TEXT NOT NULL,note TEXT NOT NULL);CREATE TABLE refs(id INTEGER PRIMARY KEY AUTOINCREMENT,owner INTEGER NOT NULL REFERENCES facts(id));CREATE TABLE details(owner INTEGER PRIMARY KEY REFERENCES facts(id) ON DELETE CASCADE,note TEXT NOT NULL,flag INTEGER NOT NULL DEFAULT 0);";
  driver.db.exec(schema);
  driver.db.exec(
    "INSERT INTO facts(label,note)VALUES('original','original');INSERT INTO details VALUES(1,'original',0)"
  );
  const left = await ReplicaStore.open(driver, { source: "wasm", epoch: "epoch", actor: "left" });
  const nodeDriver = new ReplicaDriver({});
  nodeDriver.db.exec(schema);
  const right = await ReplicaStore.open(
    nodeDriver,
    { source: "wasm", epoch: "epoch", actor: "right" },
    {},
    left.checkpoint()
  );
  try {
    left.write(db =>
      db.exec("UPDATE facts SET label='left edit';UPDATE details SET note='left detail'")
    );
    right.write(db => db.exec("UPDATE facts SET note='right edit';UPDATE details SET flag=1"));
    left.write(db => {
      db.prepare("INSERT INTO facts(label,note)VALUES('created','created')").run();
      const id = db.prepare("SELECT id FROM facts WHERE label='created'").pluck().get();
      db.prepare("INSERT INTO refs(owner)VALUES(?)").run(id);
      db.prepare("INSERT INTO details(owner,note)VALUES(?,'created detail')").run(id);
    });
    for (const frame of [...left.frames()].reverse()) await right.receive(frame);
    right.reconcile();
    for (const frame of [...right.frames()].reverse()) {
      await left.receive(frame);
      await left.receive(frame);
    }
    left.reconcile();
    expect(canonicalJson(left.logicalRows())).toBe(canonicalJson(right.logicalRows()));
    expect(
      left.driver.db.prepare("SELECT label,note FROM facts WHERE note='right edit'").get()
    ).toEqual({ label: "left edit", note: "right edit" });
    expect(
      left.driver.db
        .prepare(
          "SELECT d.note,d.flag FROM details d JOIN facts f ON f.id=d.owner WHERE f.note='right edit'"
        )
        .get()
    ).toEqual({ note: "left detail", flag: 1n });
    right.write(db =>
      db.exec(
        "UPDATE details SET note='stale detail' WHERE owner IN(SELECT id FROM facts WHERE label='created');UPDATE facts SET note='late deleted input' WHERE label='created'"
      )
    );
    left.write(db => {
      db.prepare(
        "DELETE FROM refs WHERE owner IN(SELECT id FROM facts WHERE label='created')"
      ).run();
      db.prepare("DELETE FROM facts WHERE label='created'").run();
    });
    for (const frame of [...left.frames()].reverse()) await right.receive(frame);
    right.reconcile();
    for (const frame of [...right.frames()].reverse()) await left.receive(frame);
    left.reconcile();
    expect(canonicalJson(left.logicalRows())).toBe(canonicalJson(right.logicalRows()));
    expect(
      left.driver.db.prepare("SELECT count(*) FROM facts WHERE label='created'").pluck().get()
    ).toBe(0n);
    const image = left.driver.db.serialize();
    const reopened = await ReplicaStore.open(runtime.open(image), {
      source: "wasm",
      epoch: "epoch",
      actor: "left",
    });
    try {
      expect(canonicalJson(reopened.logicalRows())).toBe(canonicalJson(right.logicalRows()));
      expect(
        reopened.driver.db
          .prepare("SELECT d.note FROM details d JOIN facts f ON f.id=d.owner ORDER BY f.id")
          .pluck()
          .all()
      ).toEqual(["left detail"]);
    } finally {
      reopened.close();
    }
  } finally {
    left.close();
    right.close();
  }
});

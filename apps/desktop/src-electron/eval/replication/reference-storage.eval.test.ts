// @vitest-environment node
import { expect, it } from "vitest";
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { statSync, writeFileSync, mkdirSync } from "node:fs";
import { resolve, relative, isAbsolute } from "node:path";
import {
  canonicalJson,
  canonicalReplicationTable,
  compileReplicationProfile,
  referenceKey,
  REPLICA_METADATA,
  type LogicalRow,
} from "@tau/db-schema/replication";
import { decodeReplicaProfileMaterial } from "@tau/database-replication/schema-history";
import { ReplicaStore } from "@tau/database-replication/store";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { ReplicaRows } from "@tau/database-replication/rows";
import { readBindings } from "@tau/database-replication/physical";
import {
  upgradeReplicaReferenceStorage,
  completeReplicaMetadataStorage,
  replicaMetadataStorageReady,
} from "@tau/database-replication/metadata-maintenance";
import { readReplicaRowWitness } from "@tau/database-replication/row-witness";
import { ReplicaIdentities } from "@tau/database-replication/reference-storage";
import {
  decodeStoredKey,
  encodeStoredKey,
  encodeStoredReference,
  decodeStoredReference,
  storedReferenceRange,
} from "@tau/database-replication/stored-values";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { peer, policies, schema } from "./fixture";
import metadataSql from "@tau/db-schema/schema/main/54_replication.sql?raw";
import { standaloneImage } from "@tau/database-replication/physical";
import { standardReplicaCodecs } from "@tau/collaboration/replication";
const { Metadata, compareMetadata } = createRequire(import.meta.url)(
  "./full-receiver-audit/metadata.cjs"
);
const { verifyProfileMaterial } = createRequire(import.meta.url)(
  "./full-receiver-audit/profile-material.cjs"
);

it.each(["Node", "WASM"] as const)(
  "%s首次基线跨分页保全后置引用与原类型，最终COMMIT失败回滚后可原库重试",
  async engine => {
    const driver =
      engine === "Node"
        ? new ReplicaDriver({}, new Database(":memory:"))
        : (await WasmReplicaRuntime.create()).open();
    const db = driver.db;
    const rules = {
      ...policies,
      a_payload: { appendOnly: true, rowSnapshot: "immutable-physical@1" as const },
      b_edges: { unorderedReferences: [["left_id", "right_id"]] as const },
      b_history: {
        identity: "keyed" as const,
        identityKey: ["former_id", "tag"],
        references: [
          {
            columns: ["former_id"],
            targetTable: "x_missing",
            targetColumns: ["id"],
            required: false,
          },
        ],
      },
      z_target: { identity: "keyed" as const, identityKey: ["title"] },
      migration_parent: { scope: "local" as const },
      migration_gate: { scope: "local" as const },
    };
    let source: ReplicaStore | undefined, target: ReplicaStore | undefined;
    try {
      db.exec(
        schema +
          metadataSql +
          `
        CREATE TABLE z_target(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT NOT NULL UNIQUE);
        CREATE TABLE a_payload(id INTEGER PRIMARY KEY AUTOINCREMENT,target INTEGER NOT NULL REFERENCES z_target(id),wide INTEGER,bits BLOB,text TEXT,real_value REAL);
        CREATE TABLE b_edges(left_id INTEGER NOT NULL REFERENCES z_target(id),right_id INTEGER NOT NULL REFERENCES z_target(id),PRIMARY KEY(left_id,right_id));
        CREATE TABLE x_missing(id INTEGER PRIMARY KEY AUTOINCREMENT);
        CREATE TABLE b_history(id TEXT PRIMARY KEY NOT NULL,former_id INTEGER NOT NULL,tag TEXT NOT NULL);
        INSERT INTO b_history VALUES('old-entry',5000,'retained');
        CREATE TABLE migration_parent(id INTEGER PRIMARY KEY);
        CREATE TABLE migration_gate(id INTEGER PRIMARY KEY,parent INTEGER REFERENCES migration_parent(id)DEFERRABLE INITIALLY DEFERRED);
        INSERT INTO z_target VALUES(9007199254740993,'original parent'),(9007199254740994,'another parent');
        INSERT INTO b_edges VALUES(9007199254740993,9007199254740994);
        WITH RECURSIVE n(i)AS(SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<131)
        INSERT INTO a_payload(target,wide,bits,text,real_value)SELECT 9007199254740993,9223372036854775807,X'00FF80','原文-'||i,1.0 FROM n;
        UPDATE a_payload SET bits=zeroblob(1048577)WHERE id=65;
        CREATE TEMP TRIGGER fail_seed_commit AFTER INSERT ON replica_state BEGIN INSERT INTO migration_gate VALUES(1,999);END;
      `
      );
      const facts = (database: Database.Database) =>
        database
          .prepare(
            "SELECT p.text,p.wide,hex(p.bits)AS bytes,typeof(p.real_value)AS real_type,z.title FROM a_payload p JOIN z_target z ON z.id=p.target ORDER BY p.text"
          )
          .all();
      const original = facts(db),
        temporary = db.prepare("SELECT name FROM sqlite_temp_schema WHERE type='table'").all();
      const configuration = { source: "bounded-source", epoch: "epoch", actor: "source" };
      await expect(ReplicaStore.open(driver, configuration, rules)).rejects.toThrow(/FOREIGN KEY/i);
      expect(facts(db)).toEqual(original);
      for (const table of [
        "replica_state",
        "replica_rows",
        "replica_identity",
        "replica_row_origins",
        "migration_gate",
      ])
        expect(db.prepare(`SELECT count(*) FROM ${table}`).pluck().get()).toBe(0n);
      expect(db.prepare("SELECT name FROM sqlite_temp_schema WHERE type='table'").all()).toEqual(
        temporary
      );
      db.exec("DROP TRIGGER fail_seed_commit");
      source = await ReplicaStore.open(driver, configuration, rules);
      db.exec("SAVEPOINT allocator_probe");
      const next = db.prepare("INSERT INTO x_missing DEFAULT VALUES RETURNING id").pluck().get();
      db.exec("ROLLBACK TO allocator_probe;RELEASE allocator_probe");
      expect(next).toBeGreaterThan(5000n);
      const incoming =
        engine === "Node"
          ? new ReplicaDriver({}, new Database(":memory:"))
          : (await WasmReplicaRuntime.create()).open();
      incoming.db.exec(
        schema +
          `CREATE TABLE z_target(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT NOT NULL UNIQUE);
        CREATE TABLE a_payload(id INTEGER PRIMARY KEY AUTOINCREMENT,target INTEGER NOT NULL REFERENCES z_target(id),wide INTEGER,bits BLOB,text TEXT,real_value REAL);
        CREATE TABLE b_edges(left_id INTEGER NOT NULL REFERENCES z_target(id),right_id INTEGER NOT NULL REFERENCES z_target(id),PRIMARY KEY(left_id,right_id));
        CREATE TABLE x_missing(id INTEGER PRIMARY KEY AUTOINCREMENT);
        CREATE TABLE b_history(id TEXT PRIMARY KEY NOT NULL,former_id INTEGER NOT NULL,tag TEXT NOT NULL);
        CREATE TABLE migration_parent(id INTEGER PRIMARY KEY);CREATE TABLE migration_gate(id INTEGER PRIMARY KEY,parent INTEGER REFERENCES migration_parent(id)DEFERRABLE INITIALLY DEFERRED);`
      );
      const baseline = source.checkpointSource(),
        baselineProfile = source.profile;
      target = await ReplicaStore.open(incoming, { ...configuration, actor: "receiver" }, rules, {
        ...baseline,
        pages: (async function* () {
          const accepted: LogicalRow[] = [];
          for await (const page of baseline.pages)
            for (let offset = 0; offset < page.length; offset += 64) {
              if (accepted.length) {
                expect(
                  incoming.db.prepare("SELECT count(*) FROM replica_state").pluck().get()
                ).toBe(0n);
                const retained = [
                  ...new ReplicaRows(incoming.db, baselineProfile).baselinePages(16),
                ].flat();
                expect(canonicalJson(retained)).toBe(canonicalJson(accepted));
              }
              const next = page.slice(offset, offset + 64);
              yield next;
              accepted.push(...next);
            }
        })(),
      });
      expect(facts(target.driver.db)).toEqual(original);
      expect(canonicalJson(target.logicalRows())).toBe(canonicalJson(source.logicalRows()));
      expect(source.frames()).toEqual([]);
      expect(db.pragma("foreign_key_check")).toEqual([]);
      expect(target.driver.db.pragma("integrity_check", { simple: true })).toBe("ok");
    } finally {
      target?.close();
      if (source) source.close();
      else if (db.open) driver.close();
    }
  },
  30000
);

it.runIf(process.env.TAU_METADATA_UPGRADE_BENCH === "1").each(["Node", "WASM"] as const)(
  "%s不可变事实存储升级分步计量且独立保全全部逻辑载荷",
  async engine => {
    const eager = process.env.TAU_METADATA_UPGRADE_EAGER === "1";
    const directory = resolve(
      "../../output/replica-business/metadata-upgrade-bench",
      `${engine}-${eager ? "eager" : "deferred"}`
    );
    mkdirSync(directory, { recursive: true });
    const driver =
      engine === "Node"
        ? new ReplicaDriver({}, new Database(":memory:"))
        : (await WasmReplicaRuntime.create()).open();
    const timings: Record<string, number> = {};
    const step = async <T>(label: string, work: () => T | Promise<T>): Promise<T> => {
      console.info("[metadata-upgrade-bench]", engine, label, "start");
      const started = performance.now();
      try {
        return await work();
      } finally {
        timings[label] = performance.now() - started;
        console.info("[metadata-upgrade-bench]", engine, label, timings[label]);
      }
    };
    const rules = {
      ...policies,
      schema_meta: { scope: "local" as const },
      audit_facts: {
        appendOnly: true,
        codecs: { subject: "operation-subject@2" },
        jsonReferences: { subject: [{ path: ["target"], targetTable: "notes", required: false }] },
      },
    };
    let store: ReplicaStore | undefined;
    let original: Database.Database | undefined;
    try {
      store = await step("original-baseline", () =>
        peer(undefined, ":memory:", "metadata-bench", {
          driver,
          policies: rules,
          codecs: standardReplicaCodecs,
          initialize(db) {
            db.exec(`CREATE TABLE schema_meta(key TEXT PRIMARY KEY NOT NULL,value TEXT NOT NULL);
            INSERT INTO notes(id,title,body)VALUES(41,'original','persistent');
            CREATE TABLE audit_facts(id INTEGER PRIMARY KEY AUTOINCREMENT,subject TEXT NOT NULL,wide INTEGER NOT NULL,real REAL NOT NULL,data BLOB NOT NULL,empty TEXT NOT NULL);
            WITH RECURSIVE facts(n)AS(SELECT 1 UNION ALL SELECT n+1 FROM facts WHERE n<4096)
            INSERT INTO audit_facts(subject,wide,real,data,empty)SELECT '{"v":1,"kind":"entity","table":"notes","target":"41"}',9223372036854775807,1.0,X'00FF80','' FROM facts;`);
          },
        })
      );
      const previous = store.profile;
      const schemaSql = "CREATE TABLE future_facts(id TEXT PRIMARY KEY NOT NULL,value TEXT)";
      const db = driver.db,
        configuration = store.configuration;
      db.prepare("INSERT INTO schema_meta VALUES(?,?)").run(
        `replica:compiled:${store.profile.hash}`,
        Buffer.from(await store.schemaMaterial()).toString()
      );
      db.prepare("UPDATE replica_state SET materialized=?").run(Buffer.from("replica-rows-v2"));
      const image = standaloneImage(db.serialize());
      writeFileSync(resolve(directory, "original.db"), image);
      writeFileSync(
        resolve(directory, "fixture.json"),
        JSON.stringify({
          configuration,
          schemaSql,
          previousProfiles: [previous],
          compactMetadata: eager,
          policies: {
            ...rules,
            audit_facts: { ...rules.audit_facts, rowSnapshot: "immutable-physical@1" },
          },
        })
      );
      original = new Database(image);
      store.close({ keepDatabase: true });
      db.exec(schemaSql);
      await step("reference-layout", () =>
        db.transaction(() => upgradeReplicaReferenceStorage(db)).immediate()
      );
      store = await step("row-witnesses", () =>
        ReplicaStore.open(
          driver,
          configuration,
          {
            ...rules,
            audit_facts: { ...rules.audit_facts, rowSnapshot: "immutable-physical@1" },
          },
          undefined,
          undefined,
          standardReplicaCodecs,
          { previousProfiles: [previous], compactMetadata: eager ? undefined : false }
        )
      );
      await step("complete-storage", () =>
        db.transaction(() => completeReplicaMetadataStorage(db)).immediate()
      );
      const target = new Database(standaloneImage(db.serialize()));
      try {
        const profiles = new Map(),
          before = new Metadata(original, "main", profiles);
        const result = await step("independent-audit", () =>
          compareMetadata(before, new Metadata(target, "main", profiles), {
            preserveBindings: true,
          })
        );
        expect(result.rows).toBeGreaterThan(4096);
        expect(replicaMetadataStorageReady(db)).toBe(true);
        writeFileSync(
          resolve(directory, "summary.json"),
          JSON.stringify({ passed: true, engine, rows: result.rows, timings }, null, 2)
        );
      } finally {
        target.close();
      }
    } finally {
      original?.close();
      store?.close();
      if (driver.db.open) driver.close();
    }
  },
  60000
);

function measureReferencePoints(
  file: string,
  samples: {
    ref: { table: string; key: string; birth: string };
    local: ReturnType<typeof decodeStoredKey>;
  }[]
) {
  const old = new Database(resolve(file, "..", "identity-baseline-probe.db"), {
      readonly: true,
      fileMustExist: true,
    }),
    next = new Database(file, { readonly: true, fileMustExist: true });
  const metrics: Record<string, number[]> = {};
  try {
    for (const connection of [old, next]) {
      connection.defaultSafeIntegers();
      connection.pragma("cache_size=-16384");
    }
    const cases = [
      { name: "beforeReference", ids: new ReplicaIdentities(old), entity: false },
      { name: "afterReference", ids: new ReplicaIdentities(next), entity: false },
      { name: "beforeEntity", ids: new ReplicaIdentities(old), entity: true },
      { name: "afterEntity", ids: new ReplicaIdentities(next), entity: true },
    ];
    for (let round = 0; round < 7; round++)
      for (const item of round % 2 ? [...cases].reverse() : cases) {
        const start = performance.now();
        for (const sample of samples) {
          const value = item.entity
            ? item.ids.binding(sample.ref.table, sample.local)
            : item.ids.byReference(sample.ref);
          if (
            !value ||
            canonicalJson(value.ref) !== canonicalJson(sample.ref) ||
            canonicalJson(value.local) !== canonicalJson(sample.local)
          )
            throw new Error("reference layout point audit failed");
        }
        (metrics[item.name] ??= []).push(((performance.now() - start) * 1000) / samples.length);
      }
  } finally {
    old.close();
    next.close();
  }
  return metrics;
}

it.runIf(!!process.env.TAU_REFERENCE_LAYOUT_DB)(
  "真实隔离元数据引用迁移逐项保全原包与基线顺序，正式点查报告包含编解码",
  async () => {
    const file = resolve(process.env.TAU_REFERENCE_LAYOUT_DB ?? ""),
      root = resolve("../../output/replica-business");
    const within = relative(root, file);
    if (isAbsolute(within) || within.startsWith(".."))
      throw new Error("only isolated metadata corpus is allowed");
    if (process.env.TAU_REFERENCE_LAYOUT_MEASURE_ONLY === "1") {
      const baseline = new Database(resolve(file, "..", "identity-baseline-probe.db"), {
        readonly: true,
        fileMustExist: true,
      });
      const samples: {
        ref: { table: string; key: string; birth: string };
        local: ReturnType<typeof decodeStoredKey>;
      }[] = [];
      let count = 0;
      try {
        for (const row of baseline
          .prepare("SELECT table_name,global_key,birth,local_key FROM identity")
          .iterate() as Iterable<{
          table_name: string;
          global_key: string;
          birth: string;
          local_key: Uint8Array;
        }>)
          if (count++ % 127 === 0)
            samples.push({
              ref: { table: row.table_name, key: row.global_key, birth: row.birth },
              local: decodeStoredKey(row.local_key),
            });
      } finally {
        baseline.close();
      }
      const report = {
        kind: "metadata-only-point-measurement",
        metricsMicroseconds: measureReferencePoints(file, samples),
        sampleCount: samples.length,
        maxRssKiB: process.resourceUsage().maxRSS,
      };
      writeFileSync(
        resolve(file, "..", "reference-storage-point-report.json"),
        JSON.stringify(report, null, 2) + "\n"
      );
      return;
    }
    const driver = new ReplicaDriver({}, file),
      db = driver.db;
    const snapshots = () =>
      Object.fromEntries(
        REPLICA_METADATA.filter(
          name => !["replica_rows", "replica_identity", "replica_reference_basis"].includes(name)
        ).map(name => {
          const columns = db.prepare(`PRAGMA table_info(${name})`).all() as {
            name: string;
            pk: bigint;
          }[];
          const order = columns
            .filter(c => c.pk > 0n)
            .sort((a, b) => Number(a.pk - b.pk))
            .map(c => `"${c.name}"`)
            .join(",");
          const hash = createHash("sha256");
          for (const row of db
            .prepare(`SELECT * FROM ${name}${order ? ` ORDER BY ${order}` : ""}`)
            .raw()
            .iterate() as Iterable<unknown[]>)
            hash.update(
              JSON.stringify(
                row.map(value =>
                  typeof value === "bigint"
                    ? { integer: String(value) }
                    : value instanceof Uint8Array
                      ? { blob: Buffer.from(value).toString("hex") }
                      : value
                )
              )
            );
          return [name, hash.digest("hex")];
        })
      );
    const before = snapshots(),
      bytesBefore = statSync(file).size;
    const counts = db
      .prepare(
        "SELECT(SELECT count(*) FROM replica_identity)AS identities,(SELECT count(*) FROM replica_rows)AS rows"
      )
      .get();
    const samples: {
      ref: { table: string; key: string; birth: string };
      local: ReturnType<typeof decodeStoredKey>;
    }[] = [];
    let at = 0;
    for (const row of db
      .prepare("SELECT table_name,global_key,birth,local_key FROM replica_identity")
      .iterate() as Iterable<{
      table_name: string;
      global_key: string;
      birth: string;
      local_key: Uint8Array;
    }>)
      if (at++ % 127 === 0)
        samples.push({
          ref: { table: row.table_name, key: row.global_key, birth: row.birth },
          local: decodeStoredKey(row.local_key),
        });
    const started = performance.now();
    try {
      db.transaction(() => upgradeReplicaReferenceStorage(db)).immediate();
      expect(snapshots()).toEqual(before);
      const afterMigrationBytes = statSync(file).size;
      db.exec("VACUUM");
      const migrationMs = performance.now() - started;
      expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
      expect(db.pragma("foreign_key_check")).toEqual([]);
      const dbstat = db
        .prepare(
          "SELECT name,count(*) AS pages,sum(pgsize)AS bytes FROM dbstat GROUP BY name ORDER BY sum(pgsize)DESC"
        )
        .all();
      driver.close();
      const metrics = measureReferencePoints(file, samples);
      const report = {
        kind: "metadata-only-production-codec",
        counts,
        bytesBefore,
        afterMigrationBytes,
        afterVacuumBytes: statSync(file).size,
        migrationMs,
        dbstat,
        metricsMicroseconds: metrics,
        sampleCount: samples.length,
        maxRssKiB: process.resourceUsage().maxRSS,
      };
      const output = resolve(file, "..", "reference-storage-corpus-report.json");
      writeFileSync(
        output,
        JSON.stringify(
          report,
          (_, value) => (typeof value === "bigint" ? String(value) : value),
          2
        ) + "\n"
      );
      console.info("[reference-storage-corpus]", output);
    } finally {
      if (db.open) driver.close();
    }
  },
  180000
);

it.each(["Node", "WASM"] as const)(
  "%s整数引用迁移保全原基线、未确认原包与SQL类型，COMMIT失败回滚后可重开续接",
  async engine => {
    const driver =
      engine === "Node"
        ? new ReplicaDriver({}, new Database(":memory:"))
        : (await WasmReplicaRuntime.create()).open();
    const declarations = {
      ...policies,
      migration_parent: { scope: "local" as const },
      migration_gate: { scope: "local" as const },
    };
    let store = await peer(undefined, ":memory:", "integer-layout", {
      driver,
      policies: declarations,
      initialize(db) {
        db.exec(
          "CREATE TABLE migration_parent(id INTEGER PRIMARY KEY);CREATE TABLE migration_gate(id INTEGER PRIMARY KEY,parent INTEGER REFERENCES migration_parent(id)DEFERRABLE INITIALLY DEFERRED);INSERT INTO folders(id,title)VALUES(42,'parent');INSERT INTO notes(id,folder_id,title,body)VALUES(42,42,'initial','baseline')"
        );
        db.prepare("INSERT INTO opaque(bits,wide)VALUES(?,?)").run(
          Buffer.from([0, 255, 128]),
          9223372036854775806n
        );
      },
    });
    const db = driver.db,
      config = store.configuration;
    let target: ReplicaStore | undefined;
    try {
      store.write(db => db.prepare("UPDATE notes SET body=? WHERE id=42").run("离线\0原值😀"));
      const logical = store.logicalRows(),
        checkpoint = store.checkpoint(),
        bindings = readBindings(db),
        frames = store.frames();
      const pages = [...new ReplicaRows(db, store.profile).baselinePages(2)];
      const durable = () => ({
        state: db.prepare("SELECT * FROM replica_state").all(),
        events: db.prepare("SELECT * FROM replica_events ORDER BY id").all(),
        outbox: db.prepare("SELECT * FROM replica_outbox ORDER BY event_id").all(),
        facts: db
          .prepare(
            "SELECT n.title,n.body,f.title AS parent,o.bits,o.wide FROM notes n JOIN folders f ON f.id=n.folder_id CROSS JOIN opaque o"
          )
          .all(),
      });
      const original = durable(),
        schema = db
          .prepare(
            "SELECT name,sql FROM sqlite_schema WHERE name IN('replica_rows','replica_identity')ORDER BY name"
          )
          .all();
      expect(original.outbox).not.toEqual([]);
      store.close({ keepDatabase: true });
      const saved = db
        .prepare(
          "SELECT table_name,global_key,birth,local_key FROM replica_identity ORDER BY table_name,global_key,birth LIMIT 1"
        )
        .get() as { table_name: string; global_key: string; birth: string; local_key: Uint8Array };
      db.prepare(
        "UPDATE replica_identity SET global_key=CAST(X'80'AS TEXT)WHERE table_name=? AND local_key=?"
      ).run(saved.table_name, saved.local_key);
      expect(() => db.transaction(() => upgradeReplicaReferenceStorage(db)).immediate()).toThrow(
        /文本不能无损编码/
      );
      expect(
        db
          .prepare(
            "SELECT hex(CAST(global_key AS BLOB))FROM replica_identity WHERE table_name=? AND local_key=?"
          )
          .pluck()
          .get(saved.table_name, saved.local_key)
      ).toBe("80");
      db.prepare("UPDATE replica_identity SET global_key=? WHERE table_name=? AND local_key=?").run(
        saved.global_key,
        saved.table_name,
        saved.local_key
      );
      const damagedLocal = Buffer.concat([
        Buffer.from('[{"kind":"text","value":"'),
        Buffer.from([128]),
        Buffer.from('"}]'),
      ]);
      db.prepare(
        "UPDATE replica_identity SET local_key=? WHERE table_name=? AND global_key=? AND birth=?"
      ).run(damagedLocal, saved.table_name, saved.global_key, saved.birth);
      expect(() => db.transaction(() => upgradeReplicaReferenceStorage(db)).immediate()).toThrow(
        /UTF|encoding|encoded data/i
      );
      expect(
        db
          .prepare(
            "SELECT local_key FROM replica_identity WHERE table_name=? AND global_key=? AND birth=?"
          )
          .pluck()
          .get(saved.table_name, saved.global_key, saved.birth)
      ).toEqual(damagedLocal);
      db.prepare(
        "UPDATE replica_identity SET local_key=? WHERE table_name=? AND global_key=? AND birth=?"
      ).run(saved.local_key, saved.table_name, saved.global_key, saved.birth);
      expect(() =>
        db
          .transaction(() => {
            upgradeReplicaReferenceStorage(db);
            throw new Error("migration-interrupted");
          })
          .immediate()
      ).toThrow("migration-interrupted");
      expect(durable()).toEqual(original);
      expect(
        db
          .prepare(
            "SELECT name,sql FROM sqlite_schema WHERE name IN('replica_rows','replica_identity')ORDER BY name"
          )
          .all()
      ).toEqual(schema);
      expect(() =>
        db
          .transaction(() => {
            upgradeReplicaReferenceStorage(db);
            db.prepare("INSERT INTO migration_gate VALUES(1,99)").run();
          })
          .immediate()
      ).toThrow(/FOREIGN|constraint/i);
      expect(durable()).toEqual(original);
      expect(db.prepare("SELECT * FROM replica_reference_basis").all()).toEqual([]);
      const nativeDirectory =
        engine === "Node" ? process.env.TAU_NATIVE_REFERENCE_MIGRATION : undefined;
      if (nativeDirectory) {
        mkdirSync(nativeDirectory, { recursive: true });
        writeFileSync(resolve(nativeDirectory, "legacy.db"), db.serialize());
      }
      db.transaction(() => upgradeReplicaReferenceStorage(db)).immediate();
      if (nativeDirectory) writeFileSync(resolve(nativeDirectory, "integer.db"), db.serialize());
      expect(durable()).toEqual(original);
      store = await ReplicaStore.open(driver, config, declarations);
      expect(store.logicalRows()).toEqual(logical);
      expect(store.checkpoint()).toEqual(checkpoint);
      expect([...new ReplicaRows(db, store.profile).baselinePages(2)]).toEqual(pages);
      expect(
        readBindings(db).sort((a, b) => referenceKey(a.ref).localeCompare(referenceKey(b.ref)))
      ).toEqual(bindings.sort((a, b) => referenceKey(a.ref).localeCompare(referenceKey(b.ref))));
      expect(store.frames()).toEqual(frames);
      store.write(db => db.prepare("UPDATE notes SET title=? WHERE id=42").run("new input"));
      target = await peer(checkpoint, ":memory:", "legacy-layout", { policies });
      target.write(db => db.prepare("UPDATE notes SET body=?").run("other device"));
      for (const frame of target.frames().reverse()) {
        await store.receive(frame);
        await store.receive(frame);
      }
      for (const frame of store.frames().reverse()) {
        await target.receive(frame);
        await target.receive(frame);
      }
      store.reconcile();
      target.reconcile();
      expect(store.logicalRows()).toEqual(target.logicalRows());
      const after = store.logicalRows(),
        afterFrames = store.frames();
      store.close({ keepDatabase: true });
      db.transaction(() => upgradeReplicaReferenceStorage(db)).immediate();
      store = await ReplicaStore.open(driver, config, declarations);
      expect(store.logicalRows()).toEqual(after);
      expect(store.frames()).toEqual(afterFrames);
      expect([...new ReplicaRows(db, store.profile).baselinePages(2)]).toEqual(pages);
      expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
      expect(db.pragma("foreign_key_check")).toEqual([]);
      db.prepare("UPDATE sqlite_sequence SET seq=? WHERE name='replica_rows'").run(
        9223372036854775806n
      );
      store.write(db => db.prepare("INSERT INTO notes(title,body)VALUES('last','i64')").run());
      expect(db.prepare("SELECT MAX(id)FROM replica_rows").safeIntegers().pluck().get()).toBe(
        9223372036854775807n
      );
      const beforeFull = store.logicalRows(),
        framesBeforeFull = store.frames();
      expect(() =>
        store.write(db =>
          db.prepare("INSERT INTO notes(title,body)VALUES('overflow','rollback')").run()
        )
      ).toThrow(/full/i);
      expect(store.logicalRows()).toEqual(beforeFull);
      expect(store.frames()).toEqual(framesBeforeFull);
    } finally {
      target?.close();
      store.close();
      if (db.open) driver.close();
    }
  }
);

it.each(["Node", "WASM"] as const)(
  "%s紧凑引用往返保留原文字、SQL键类型和生命期，未知字符串不被重解释",
  async engine => {
    const driver =
      engine === "Node"
        ? new ReplicaDriver({}, new Database(":memory:"))
        : (await WasmReplicaRuntime.create()).open();
    const basis = {
      sharedBirth: "baseline",
      tables: [
        "facts",
        ...Array.from({ length: 128 }, (_, index) => `table_${index}`),
        "other_facts",
      ],
    };
    const keys = [
      "d55d8178-f37b-4461-a68a-a04662014db1",
      "D55D8178-F37B-4461-A68A-A04662014DB1",
      "0123456789abcdef".repeat(8),
      canonicalJson([
        { kind: "integer", value: "-9223372036854775808" },
        { kind: "real", value: 1 },
        { kind: "blob", value: "00ff" },
        { kind: "text", value: "中文\u0000😀" },
        { kind: "null" },
      ]),
      '[{"kind":"future","value":0}]',
      ' [ {"kind":"integer", "value":"1"} ] ',
      '\ufeff中文\u0000\n"\\😀',
      "\ud800",
      "\udfff",
      canonicalJson([{ kind: "text", value: "\ud800" }]),
    ];
    try {
      driver.db.exec("CREATE TABLE refs(encoded BLOB PRIMARY KEY,original TEXT NOT NULL)");
      const insert = driver.db.prepare("INSERT INTO refs VALUES(?,?)");
      for (const key of keys)
        for (const birth of [basis.sharedBirth, "other", "7dc3f8ba-d55f-4822-93ab-68457634e3b1"])
          for (const table of ["facts", "other_facts"]) {
            const ref = { table, key, birth },
              encoded = encodeStoredReference(ref, basis);
            insert.run(encoded, JSON.stringify(ref));
            expect(() =>
              decodeStoredReference(encoded, { ...basis, sharedBirth: "wrong-context" })
            ).toThrow();
            expect(() => decodeStoredReference(encoded.subarray(0, -1), basis)).toThrow();
            expect(() => decodeStoredReference(new Uint8Array([...encoded, 0]), basis)).toThrow();
          }
      const rows = driver.db.prepare("SELECT encoded,original FROM refs").all() as {
        encoded: Uint8Array;
        original: string;
      }[];
      if (engine === "Node" && process.env.TAU_NATIVE_REFERENCE_CORPUS) {
        writeFileSync(
          process.env.TAU_NATIVE_REFERENCE_CORPUS,
          JSON.stringify({
            material: canonicalJson({
              version: 2,
              basis,
              sha256: createHash("sha256").update(canonicalJson(basis)).digest("hex"),
            }),
            cases: rows.map(row => ({
              original: row.original,
              encoded: Buffer.from(row.encoded).toString("hex"),
              sqlText: Object.values(JSON.parse(row.original) as Record<string, string>).every(
                value => Buffer.from(value, "utf8").toString("utf8") === value
              ),
            })),
          })
        );
      }
      for (const row of rows) {
        expect(decodeStoredReference(row.encoded, basis)).toEqual(JSON.parse(row.original));
        const damaged = new Uint8Array(row.encoded);
        damaged[0]! ^= 128;
        expect(() => decodeStoredReference(damaged, basis)).toThrow();
      }
      for (const key of keys) {
        const values = driver.db
          .prepare("SELECT original FROM refs WHERE encoded>=? AND encoded<?")
          .pluck()
          .all(...storedReferenceRange("facts", key, basis)) as string[];
        expect(new Set(values.map(value => JSON.parse(value).birth))).toEqual(
          new Set([basis.sharedBirth, "other", "7dc3f8ba-d55f-4822-93ab-68457634e3b1"])
        );
        for (const value of values)
          expect(JSON.parse(value)).toMatchObject({ table: "facts", key });
      }
    } finally {
      driver.close();
    }
  }
);

it.each(["Node", "WASM"] as const)(
  "%s整批存储升级仅在见证与身份共同提交后完成，COMMIT失败可保全原包重试",
  async engine => {
    const driver =
      engine === "Node"
        ? new ReplicaDriver({}, new Database(":memory:"))
        : (await WasmReplicaRuntime.create()).open();
    const oldRules = {
      ...policies,
      notes: { ...policies.notes, appendOnly: true },
      migration_parent: { scope: "local" as const },
      migration_gate: { scope: "local" as const },
      schema_meta: { scope: "local" as const },
      audit_facts: {
        appendOnly: true,
        codecs: { subject: "operation-subject@2" },
        jsonReferences: { subject: [{ path: ["target"], targetTable: "notes", required: false }] },
      },
    };
    let store = await peer(undefined, ":memory:", "completion", {
      driver,
      policies: oldRules,
      codecs: standardReplicaCodecs,
      initialize(db) {
        db.exec(
          "CREATE TABLE schema_meta(key TEXT PRIMARY KEY NOT NULL,value TEXT NOT NULL);CREATE TABLE migration_parent(id INTEGER PRIMARY KEY);CREATE TABLE migration_gate(id INTEGER PRIMARY KEY,parent INTEGER REFERENCES migration_parent(id)DEFERRABLE INITIALLY DEFERRED);INSERT INTO notes(id,title,body)VALUES(41,'original','persistent')"
        );
        db.exec(
          `CREATE TABLE audit_facts(id INTEGER PRIMARY KEY AUTOINCREMENT,subject TEXT NOT NULL,wide INTEGER NOT NULL,real REAL NOT NULL,data BLOB NOT NULL,empty TEXT NOT NULL);INSERT INTO audit_facts(subject,wide,real,data,empty)VALUES('{"v":1,"kind":"entity","table":"notes","target":"41"}',9223372036854775807,1.0,X'00FF80','')`
        );
      },
    });
    const db = driver.db,
      configuration = store.configuration;
    let originalDriver: ReturnType<typeof driver.fork> | undefined;
    try {
      store.write(db => db.exec("INSERT INTO folders(title)VALUES('unconfirmed')"));
      const original = store.checkpoint(),
        frames = store.frames(),
        current = store.logicalRows();
      const checkScopes = (rows: ReplicaRows) => {
        for (const table of store.profile.tables) {
          const scoped = [...rows.currentPages(1, table.name)].flat();
          expect(scoped.map(row => canonicalJson(row)).sort()).toEqual(
            current
              .filter(row => row.ref.table === table.name)
              .map(row => canonicalJson(row))
              .sort()
          );
        }
      };
      checkScopes(new ReplicaRows(db, store.profile));
      db.prepare("INSERT INTO schema_meta VALUES(?,?)").run(
        `replica:compiled:${store.profile.hash}`,
        Buffer.from(await store.schemaMaterial()).toString()
      );
      originalDriver = driver.fork(standaloneImage(db.serialize()));
      store.close({ keepDatabase: true });
      const rules = {
        ...oldRules,
        notes: { ...oldRules.notes, rowSnapshot: "immutable-physical@1" as const },
        audit_facts: { ...oldRules.audit_facts, rowSnapshot: "immutable-physical@1" as const },
      };
      store = await ReplicaStore.open(
        driver,
        configuration,
        rules,
        undefined,
        undefined,
        standardReplicaCodecs
      );
      expect(replicaMetadataStorageReady(db)).toBe(false);
      const baseline = db.prepare("SELECT * FROM replica_rows ORDER BY row_key").all();
      expect(() =>
        db
          .transaction(() => {
            completeReplicaMetadataStorage(db);
            db.exec("INSERT INTO migration_gate VALUES(1,99)");
          })
          .immediate()
      ).toThrow(/FOREIGN|constraint/i);
      expect(replicaMetadataStorageReady(db)).toBe(false);
      expect(db.prepare("SELECT * FROM replica_rows ORDER BY row_key").all()).toEqual(baseline);
      expect(db.prepare("SELECT * FROM replica_reference_basis").all()).toEqual([]);
      expect(store.frames()).toEqual(frames);
      db.transaction(() => completeReplicaMetadataStorage(db)).immediate();
      store.close({ keepDatabase: true });
      store = await ReplicaStore.open(
        driver,
        configuration,
        rules,
        undefined,
        undefined,
        standardReplicaCodecs
      );
      expect(replicaMetadataStorageReady(db)).toBe(true);
      expect(store.checkpoint()).toEqual(original);
      expect(store.logicalRows()).toEqual(current);
      expect(store.frames()).toEqual(frames);
      checkScopes(new ReplicaRows(db, store.profile));
      // 本机编译缓存允许列重排，但不能借保持原hash覆盖字段契约。
      const cache = JSON.parse(JSON.stringify(store.profile));
      delete cache.definition;
      for (const table of cache.tables) table.columns.reverse();
      const input = {
        hash: store.profile.hash,
        material: Buffer.from(await store.schemaMaterial()).toString(),
        cache,
      };
      const protocol = {
        canonicalJson,
        canonicalReplicationTable,
        compileReplicationProfile,
        decodeReplicaProfileMaterial,
      };
      expect((await verifyProfileMaterial(input, protocol)).cacheValidated).toBe(true);
      cache.tables[0].fields[0].id = "changed-contract";
      await expect(verifyProfileMaterial(input, protocol)).rejects.toThrow(
        "profile-cache-contract-differs"
      );
      const row = original.rows.find(row => row.ref.table === "notes");
      if (!row) throw new Error("original immutable baseline absent");
      const payload = db
        .prepare(
          "SELECT r.baseline FROM replica_rows r JOIN replica_identity i ON i.id=r.id WHERE i.table_name='notes'"
        )
        .pluck()
        .get() as Uint8Array;
      const bytes = Buffer.from(canonicalJson(row));
      expect(readReplicaRowWitness(payload)).toMatchObject({
        sha256: createHash("sha256").update(bytes).digest("hex"),
        bytes: bytes.length,
      });
      const typedOriginal = original.rows.find(row => row.ref.table === "audit_facts");
      if (!typedOriginal) throw new Error("typed immutable original absent");
      const typedPayload = db
        .prepare(
          "SELECT r.baseline FROM replica_rows r JOIN replica_identity i ON i.id=r.id WHERE i.table_name='audit_facts'"
        )
        .pluck()
        .get() as Uint8Array;
      expect(readReplicaRowWitness(typedPayload)).toMatchObject({
        sha256: createHash("sha256").update(canonicalJson(typedOriginal)).digest("hex"),
      });
      const storage = new ReplicaRows(db, store.profile);
      const records = original.rows.map(row => {
        const record = storage.baselineRecord(row.ref, 4 * 1024 * 1024);
        if (!record) throw new Error("original baseline page record absent");
        return record;
      });
      const readPage = () => store.readBaselineRecords(records, original);
      expect(canonicalJson(readPage())).toBe(canonicalJson(original.rows));
      const title = db.prepare("SELECT title FROM notes WHERE id=41").pluck().get();
      db.prepare("UPDATE notes SET title='changed after previous page' WHERE id=41").run();
      expect(readPage).toThrow("REPLICA_STORAGE_DAMAGED");
      db.prepare("UPDATE notes SET title=? WHERE id=41").run(title);
      expect(canonicalJson(readPage())).toBe(canonicalJson(original.rows));
      expect(db.pragma("foreign_key_check")).toEqual([]);
      expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
      const profiles = new Map(),
        auditSource = new Database(standaloneImage(originalDriver.db.serialize())),
        auditTarget = new Database(standaloneImage(db.serialize())),
        before = new Metadata(auditSource, "main", profiles),
        after = new Metadata(auditTarget, "main", profiles);
      try {
        expect(compareMetadata(before, after, { preserveBindings: true }).rows).toBe(
          original.rows.length + 1
        );
        expect(
          compareMetadata(before, after, { bindingsOnly: true, preserveBindings: true })
        ).toMatchObject({
          bindingsOnly: true,
          rows: 0,
          payloads: 0,
          identities: Number(
            auditSource.prepare("SELECT count(*) FROM replica_identity").pluck().get()
          ),
        });
        const address = new ReplicaIdentities(auditTarget).address(row.ref),
          local = auditTarget
            .prepare("SELECT local_key FROM replica_identity WHERE id=?")
            .pluck()
            .get(address);
        auditTarget
          .prepare("UPDATE replica_identity SET local_key=? WHERE id=?")
          .run(encodeStoredKey([{ kind: "integer", value: "9876543210" }]), address);
        expect(() =>
          compareMetadata(before, after, { bindingsOnly: true, preserveBindings: true })
        ).toThrow("original-local-binding-differs");
        auditTarget
          .prepare("UPDATE replica_identity SET local_key=? WHERE id=?")
          .run(local, address);
        const reference = auditTarget
            .prepare("SELECT row_key FROM replica_identity WHERE id=?")
            .pluck()
            .get(address) as Buffer,
          damagedReference = Buffer.from(reference);
        damagedReference[damagedReference.length - 1] ^= 1;
        auditTarget
          .prepare("UPDATE replica_identity SET row_key=? WHERE id=?")
          .run(damagedReference, address);
        expect(() => [...after.identities()]).toThrow("reference-crc-mismatch");
        auditTarget
          .prepare("UPDATE replica_identity SET row_key=? WHERE id=?")
          .run(reference, address);
        const corrupt = Buffer.from(payload);
        corrupt[corrupt.length - 1] ^= 1;
        auditTarget
          .prepare(
            "UPDATE replica_rows SET baseline=? WHERE id=(SELECT id FROM replica_identity WHERE table_name='notes')"
          )
          .run(corrupt);
        expect(() => compareMetadata(before, after)).toThrow("physical-witness-hash-mismatch");
        auditTarget
          .prepare(
            "UPDATE replica_rows SET baseline=? WHERE id=(SELECT id FROM replica_identity WHERE table_name='notes')"
          )
          .run(payload);
        auditTarget.prepare("UPDATE notes SET title='unexpected physical edit' WHERE id=41").run();
        expect(() => compareMetadata(before, after)).toThrow("physical-witness-hash-mismatch");
      } finally {
        auditSource.close();
        auditTarget.close();
      }
    } finally {
      store.close();
      if (db.open) driver.close();
      originalDriver?.close();
    }
  }
);

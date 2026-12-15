// @vitest-environment node
import { ReplicaRows } from "@tau/database-replication/rows";
import { ReplicaStore } from "@tau/database-replication/store";
import {
  packReplicaMetadata,
  replicaSchemaCookieMatches,
} from "@tau/database-replication/metadata-maintenance";
import {
  decodeStoredReference,
  encodeStoredReference,
  storedReferenceRange,
} from "@tau/database-replication/stored-values";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { canonicalJson, type LogicalRow } from "@tau/db-schema/replication";
import metadataSql from "@tau/db-schema/schema/main/54_replication.sql?raw";
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { policies, schema } from "./fixture";

it("首次分页加入不自动压页，显式压页后原语句与结构 cookie 仍能捕获新事实", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tau-first-packed-join-"));
  const source = new ReplicaDriver(),
    target = new ReplicaDriver({}, new Database(join(directory, "target.db")));
  const ddl =
    "CREATE TABLE facts(id INTEGER PRIMARY KEY,body TEXT NOT NULL);CREATE TABLE schema_meta(key TEXT PRIMARY KEY NOT NULL,value TEXT NOT NULL,updated_at INTEGER NOT NULL DEFAULT 0)";
  const rules = {
    facts: {
      identity: "natural" as const,
      appendOnly: true,
      rowSnapshot: "immutable-physical@1" as const,
    },
    schema_meta: { scope: "local" as const },
  };
  let original: ReplicaStore | undefined, received: ReplicaStore | undefined;
  try {
    for (const driver of [source, target]) driver.db.exec(ddl + ";" + metadataSql);
    source.db.exec("INSERT INTO facts VALUES(1,'original')");
    original = await ReplicaStore.open(
      source,
      { source: "packed-join", epoch: "first", actor: "source" },
      rules
    );
    const cookie = String(target.db.pragma("schema_version", { simple: true }));
    const statement = target.db.prepare("INSERT INTO facts VALUES(2,'after-join')");
    received = await ReplicaStore.open(
      target,
      { source: "packed-join", epoch: "first", actor: "receiver" },
      rules,
      original.checkpointSource(),
      undefined,
      undefined,
      { metadataStorage: 2 }
    );
    expect(received.checkpoint()).toEqual(original.checkpoint());
    expect(String(target.db.pragma("schema_version", { simple: true }))).toBe(cookie);
    expect(packReplicaMetadata(target.db, true)).toBe(true);
    expect(received.checkpoint()).toEqual(original.checkpoint());
    expect(String(target.db.pragma("schema_version", { simple: true }))).not.toBe(cookie);
    expect(replicaSchemaCookieMatches(target.db, cookie)).toBe(true);
    received.write(() => statement.run());
    expect(received.frames()).toHaveLength(1);
    const frame = received.frames()[0];
    if (!frame) throw new Error("加入后的新输入缺少原包");
    expect(await original.receive(frame)).toBe("known");
    original.reconcile();
    expect(source.db.prepare("SELECT body FROM facts WHERE id=2").pluck().get()).toBe("after-join");
  } finally {
    if (original) original.close();
    else source.close();
    if (received) received.close();
    else target.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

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

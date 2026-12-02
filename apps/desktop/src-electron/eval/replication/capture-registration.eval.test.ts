// @vitest-environment node
import { expect, it } from "vitest";
import Database from "better-sqlite3";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import schema from "@tau/db-schema/schema/main.sql?raw";
import {
  canonicalJson,
  compileReplicationProfile,
  decodeReplicaEvent,
  replicaMetadataPolicies,
  type TablePolicy,
} from "@tau/db-schema/replication";
import {
  prepareCaptureRegistration,
  readCaptureRegistration,
} from "@tau/database-replication/capture-registration";
import {
  CapturedSourcePlanner,
  type CapturedSourceConfiguration,
} from "@tau/database-replication/captured-source";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { ReplicaStore } from "@tau/database-replication/store";
import { AutomaticReplicaSync } from "@tau/database-replication/transport";
import {
  LoopbackReplicaProvider,
  startLocalReplicaRelay,
} from "../../main/modules/database-replication/local-relay";
import { nativeCaptureTail, nativeResourcePort } from "./native-resource-port";

const configuration: CapturedSourceConfiguration = {
  sourceId: "library",
  generation: "generation",
  epoch: "epoch",
  actor: "source",
  profileHash: "a".repeat(64),
  tables: ["facts", "local_proof"],
};
it.each([
  { ...configuration, actor: "other" },
  { ...configuration, profileHash: "b".repeat(64) },
  { ...configuration, tables: ["local_proof"] },
])("旧配置身份或事实覆盖不匹配时拒绝按新规则解释队列：%#", previous => {
  expect(() =>
    readCaptureRegistration(
      { configuration: previous, stamp: "stamp", pending: true },
      configuration,
      {
        facts: {},
        local_proof: { scope: "local" },
      }
    )
  ).toThrow("REPLICA_CAPTURE_MIGRATION_REQUIRED");
});

it.runIf(process.env.TAU_CAPTURE_REGISTRATION_STRESS === "1")(
  "原配置积压逐笔确认后原子扩展，确认故障、崩溃及丢回执重开仍保留原事件和新输入",
  async () => {
    const directory = resolve("../../output/replica-business/capture-registration", randomUUID());
    mkdirSync(directory, { recursive: true });
    const file = join(directory, "main.db");
    const db = new Database(file);
    const business =
      "CREATE TABLE migration_facts(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT NOT NULL,score INTEGER NOT NULL,note TEXT NOT NULL);CREATE TABLE migration_local(id INTEGER PRIMARY KEY,note TEXT NOT NULL);";
    db.exec(schema + business);
    db.exec(
      "INSERT INTO library_identity VALUES(1,'library','base',NULL,1);INSERT INTO schema_meta VALUES('local_generation','generation',1)"
    );
    for (let id = 1; id <= 4; id++)
      db.prepare("INSERT INTO migration_facts VALUES(?,?,0,'original')").run(id, `baseline-${id}`);
    const policies: Record<string, TablePolicy> = Object.fromEntries(
      readReplicationCatalog(db).map(table => [
        table.name,
        table.name === "migration_facts" ? {} : { scope: "local" },
      ])
    );
    const profile = await compileReplicationProfile(
      readReplicationCatalog(db),
      { ...policies, ...replicaMetadataPolicies },
      async bytes => createHash("sha256").update(bytes).digest("hex")
    );
    const previous: CapturedSourceConfiguration = {
      sourceId: "library",
      generation: "generation",
      epoch: "migration",
      actor: "native",
      profileHash: profile.hash,
      tables: ["migration_facts"],
    };
    const target = { ...previous, tables: ["migration_facts", "migration_local"] };
    const scope = (config: CapturedSourceConfiguration) => ({
      database: "library",
      configuration: config,
    });
    const open = () =>
      nativeResourcePort(directory, join(directory, "native.log"), {
        test: "database::capture::tests::native_capture_ports",
        environment: { TAU_NATIVE_CAPTURE_DB: file },
        marker: "TAU_NATIVE_CAPTURE_REPLY:",
      });
    let port = open();
    const stores: ReplicaStore[] = [];
    const syncs: AutomaticReplicaSync[] = [];
    let relay: Awaited<ReturnType<typeof startLocalReplicaRelay>> | undefined;
    let baseline: ReplicaStore | undefined;
    let crashConversion = false,
      crashExtension = false,
      lateExtension = false;
    let converted = 0;
    const queue = () => ({
      batches: db.prepare("SELECT * FROM replica_capture_batches ORDER BY id").all(),
      parts: db.prepare("SELECT * FROM replica_capture_parts ORDER BY batch_id,part").all(),
    });
    const savedConfiguration = () =>
      db.prepare("SELECT configuration FROM replica_capture_state WHERE id='main'").pluck().get();
    const planner = (config: CapturedSourceConfiguration) =>
      new CapturedSourcePlanner(
        {
          check: () => undefined,
          observe: () => port.request({ action: "observe", scope: scope(config) }),
          tail: input => nativeCaptureTail(port, config, input),
          async snapshot() {
            const value = await port.request<{ stamp: string; image: string }>({
              action: "snapshot",
            });
            return { stamp: value.stamp, image: Buffer.from(value.image, "base64") };
          },
          async inverse(receipt) {
            return Buffer.from(
              await port.request<string>({ action: "inverse", scope: scope(config), receipt }),
              "base64"
            );
          },
          async commit(input) {
            const crash = crashConversion;
            crashConversion = false;
            const value = await port.request<string | null>({
              action: "convert",
              scope: scope(config),
              ...input,
              bytes: Buffer.from(input.bytes).toString("base64"),
              crashAfter: crash,
            });
            if (value !== null) converted += input.receipts.length;
            return value;
          },
        },
        {
          configuration: config,
          policies,
          createDriver: bytes => new ReplicaDriver({}, Buffer.from(bytes)),
          maxBatches: 5,
        }
      );
    const prepare = () =>
      prepareCaptureRegistration(target, policies, {
        check: () => undefined,
        inspect: () => port.request({ action: "registration", scope: scope(target) }),
        createPlanner: async config => planner(config),
        async extend(input) {
          if (lateExtension) {
            lateExtension = false;
            await port.request({
              action: "write",
              sql: "UPDATE migration_facts SET score=score+1 WHERE id=1",
            });
          }
          const crash = crashExtension;
          const changed = await port.request<string | null>({
            action: "extendCapture",
            scope: scope(target),
            ...input,
            crashAfter: crash,
          });
          if (changed !== null) crashExtension = false;
          return changed;
        },
      });
    const reopen = async () => {
      await port.close().catch(error => {
        if (!(error instanceof Error) || !/exited (94|97)/.test(error.message)) throw error;
      });
      port = open();
    };
    try {
      await port.request({ action: "configure", configuration: previous });
      baseline = await ReplicaStore.open(
        new ReplicaDriver({}, db),
        { source: "library", epoch: "migration", actor: "native" },
        policies
      );
      const checkpoint = baseline.checkpoint();
      const unchanged = new Set(
        (
          db
            .prepare(
              "SELECT global_key FROM replica_identity WHERE table_name='migration_facts' AND local_key<>?"
            )
            .all(canonicalJson([{ kind: "integer", value: "1" }])) as { global_key: string }[]
        ).map(row => row.global_key)
      );
      expect(unchanged.size).toBeGreaterThan(0);
      baseline.write(connection =>
        connection.exec("UPDATE migration_facts SET score=9 WHERE id=1")
      );
      const originalEvents = db.prepare("SELECT id,payload FROM replica_events ORDER BY id").all();
      expect(originalEvents.length).toBeGreaterThan(0);
      for (let round = 0; round < 24; round++)
        await port.request({
          action: "write",
          sql: `UPDATE migration_facts SET score=score+1 WHERE id=1;INSERT INTO migration_facts(title,score,note)VALUES('old-${round}',${round},'old queue')`,
        });
      const originalQueue = queue(),
        originalConfig = savedConfiguration();
      expect(originalQueue.batches).toHaveLength(24);
      await db.backup(join(directory, "before.db"));
      await port.request({ action: "failConversion" });
      await expect(prepare()).rejects.toThrow("native conversion fault");
      expect(queue()).toEqual(originalQueue);
      expect(savedConfiguration()).toBe(originalConfig);
      expect(db.prepare("SELECT id,payload FROM replica_events ORDER BY id").all()).toEqual(
        originalEvents
      );
      await port.request({ action: "resumeConversion" });
      crashConversion = true;
      await expect(prepare()).rejects.toThrow();
      expect(queue().batches).toHaveLength(19);
      expect(savedConfiguration()).toBe(originalConfig);
      await db.backup(join(directory, "after-conversion-crash.db"));
      await reopen();
      await port.request({
        action: "unmanaged",
        sql: "CREATE TEMP TRIGGER fail_extension BEFORE UPDATE ON main.replica_capture_state BEGIN SELECT RAISE(ABORT,'extension fault');END",
      });
      await expect(prepare()).rejects.toThrow("extension fault");
      expect(queue().batches).toEqual([]);
      expect(savedConfiguration()).toBe(originalConfig);
      await port.request({ action: "unmanaged", sql: "DROP TRIGGER fail_extension" });
      lateExtension = true;
      crashExtension = true;
      // 首次扩展遇到晚到业务写入应返回stale，第二次才会真正提交并丢失回执。
      await expect(prepare()).rejects.toThrow();
      expect(JSON.parse(String(savedConfiguration()))).toEqual(target);
      await reopen();
      await port.request({
        action: "write",
        sql: "UPDATE migration_facts SET score=score+1 WHERE id=1;INSERT INTO migration_local VALUES(1,'new dependency')",
      });
      const newQueue = queue();
      expect(newQueue.batches).toHaveLength(1);
      await prepare();
      expect(queue()).toEqual(newQueue);
      for (let round = 1; round < 12; round++)
        await port.request({
          action: "write",
          sql: `UPDATE migration_facts SET score=score+1 WHERE id=1;UPDATE migration_local SET note='dependency-${round}' WHERE id=1`,
        });
      const drain = planner(target);
      try {
        for (;;) {
          const result = await drain.convert();
          if (result.status === "idle" || (result.status === "committed" && !result.pending)) break;
        }
      } finally {
        await drain.close();
      }
      expect(queue().batches).toEqual([]);
      expect(queue().parts).toEqual([]);
      expect(db.prepare("SELECT score FROM migration_facts WHERE id=1").pluck().get()).toBe(46n);
      expect(db.prepare("SELECT note FROM migration_local").pluck().get()).toBe("dependency-11");
      for (const original of originalEvents as { id: string; payload: Buffer }[])
        expect(
          db.prepare("SELECT payload FROM replica_events WHERE id=?").pluck().get(original.id)
        ).toEqual(original.payload);
      const nativeEvents = db
        .prepare("SELECT payload FROM replica_events WHERE actor='native' ORDER BY sequence")
        .all() as { payload: Buffer }[];
      expect(nativeEvents).toHaveLength(38);
      for (const row of nativeEvents)
        for (const change of decodeReplicaEvent(row.payload, profile, baseline.limits).mutations)
          expect(unchanged.has(change.row.key)).toBe(false);
      baseline.close();
      baseline = undefined;
      const source = await ReplicaStore.open(
        new ReplicaDriver({}, file),
        { source: "library", epoch: "migration", actor: "native" },
        policies
      );
      stores.push(source);
      const peer = async (actor: string, full = false) => {
        const driver = new ReplicaDriver({}, join(directory, `${actor}.db`));
        driver.db.exec(schema + business);
        const store = await ReplicaStore.open(
          driver,
          { source: "library", epoch: "migration", actor },
          policies,
          checkpoint,
          undefined,
          undefined,
          { eventWindow: full ? false : undefined }
        );
        stores.push(store);
        return store;
      };
      const receiver = await peer("receiver"),
        full = await peer("full", true);
      receiver.write(connection => {
        const changed = connection
          .prepare("UPDATE migration_facts SET note='remote input' WHERE title='baseline-1'")
          .run();
        expect(Number(changed.changes)).toBe(1);
      });
      relay = await startLocalReplicaRelay({ database: join(directory, "relay.db") });
      for (const store of [source, receiver]) {
        const sync = new AutomaticReplicaSync(
          store,
          new LoopbackReplicaProvider(relay.url, relay.token),
          1,
          60000
        );
        syncs.push(sync);
        await sync.start();
      }
      for (let pass = 0; pass < 3; pass++) for (const sync of syncs) await sync.flush();
      for (const frame of [...source.frames()].reverse()) {
        await full.receive(frame);
        await full.receive(frame);
      }
      full.reconcile();
      for (const store of [receiver, full])
        expect(canonicalJson(store.logicalRows())).toBe(canonicalJson(source.logicalRows()));
      for (const store of stores) {
        expect(
          store.driver.db
            .prepare("SELECT score,note FROM migration_facts WHERE title='baseline-1'")
            .get()
        ).toEqual({ score: 46n, note: "remote input" });
        expect(store.outcomes().every(outcome => outcome.status === "applied")).toBe(true);
        expect(store.driver.db.pragma("foreign_key_check")).toEqual([]);
        expect(store.driver.db.pragma("integrity_check", { simple: true })).toBe("ok");
      }
      writeFileSync(
        join(directory, "summary.json"),
        JSON.stringify(
          {
            directory,
            oldTransactions: 24,
            newTransactions: 12,
            lateTransactions: 1,
            nativeEvents: nativeEvents.length,
            confirmedReplies: converted,
            constructionOnly: true,
            fullObjectiveComplete: false,
          },
          null,
          2
        )
      );
      writeFileSync(
        resolve("../../output/replica-business/capture-registration-latest.json"),
        JSON.stringify({ directory })
      );
    } finally {
      for (const sync of syncs.reverse()) await sync.stop();
      for (const store of stores.reverse()) if (store.driver.db.open) store.close();
      await relay?.close();
      await port.close().catch(() => undefined);
      if (baseline) baseline.close();
      else if (db.open) db.close();
    }
  },
  300000
);

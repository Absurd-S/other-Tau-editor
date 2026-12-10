import { mainReplicaBootstrapPreparation } from "@tau/database-replication/main/preparation";
import { confirmPluginStorageReadOnly } from "@tau/database-replication/main/plugin-storage-values";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { mobileReplicaCodecs } from "../../../../mobile/src/services/replica-codecs";
import { mobileContentReplicaProjection } from "../../../../mobile/src/services/replica-content-projection";
import {
  mainReplicaStoreOptions,
  mainReplicaCaptureTables,
} from "@tau/database-replication/main/storage";
import { auditMainReplicationCatalog } from "@tau/db-schema/main-replication";
import { dateTime } from "@tau/database-replication/main/task-time";
import * as Y from "yjs";
import { readNodeDocument } from "@tau/collaboration";
import { createTestDocument } from "@tau/collaboration/src/testing/node-document";
// @vitest-environment node
import { expect, it, vi } from "vitest";
vi.mock("electron");
vi.mock("../../main/modules/video-note-index-queue");
import { contentReplicaProjection } from "../../main/modules/database-replication/content-projection";
import { desktopReplicaCodecs } from "../../main/modules/database-replication/codecs";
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
import { ReplicaIdentities } from "@tau/database-replication/reference-storage";
import { RecoveryRowStore } from "@tau/database-replication/recovery-rows";
import { prepareReplicaBootstrap } from "@tau/database-replication/bootstrap";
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
      const bindings = new ReplicaIdentities(db);
      const unchanged = new Set(
        ["2", "3", "4"].map(
          value => bindings.binding("migration_facts", [{ kind: "integer", value }])!.ref.key
        )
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

it.runIf(process.env.TAU_CAPTURE_REGISTRATION_STRESS === "1")(
  "首次登记重规划并发输入，提交故障及提交后崩溃重开不覆盖原基线或新捕获",
  async () => {
    const directory = resolve("../../output/replica-business/bootstrap", randomUUID());
    mkdirSync(directory, { recursive: true });
    const file = join(directory, "main.db"),
      db = new Database(file);
    db.exec(
      schema +
        "CREATE TABLE bootstrap_facts(id INTEGER PRIMARY KEY AUTOINCREMENT,label TEXT NOT NULL,score INTEGER NOT NULL,bytes BLOB,wide INTEGER);"
    );
    db.exec(
      "INSERT INTO library_identity VALUES(1,'library','base',NULL,1);INSERT INTO schema_meta VALUES('local_generation','generation',1)"
    );
    for (let id = 1; id <= 64; id++)
      db.prepare("INSERT INTO bootstrap_facts VALUES(?,?,0,x'00FF',9007199254740993)").run(
        id,
        `original-${id}`
      );
    const original = db.prepare("SELECT * FROM bootstrap_facts ORDER BY id").safeIntegers().all();
    const policies: Record<string, TablePolicy> = Object.fromEntries(
      readReplicationCatalog(db).map(table => [
        table.name,
        table.name === "bootstrap_facts" ? {} : { scope: "local" },
      ])
    );
    const profile = await compileReplicationProfile(
      readReplicationCatalog(db),
      { ...policies, ...replicaMetadataPolicies },
      async bytes => createHash("sha256").update(bytes).digest("hex")
    );
    const configuration: CapturedSourceConfiguration = {
      sourceId: "library",
      generation: "generation",
      epoch: "bootstrap",
      actor: "native",
      profileHash: profile.hash,
      tables: ["bootstrap_facts"],
    };
    const scope = { database: "library", configuration };
    const open = () =>
      nativeResourcePort(directory, join(directory, "native.log"), {
        test: "database::capture::tests::native_capture_ports",
        environment: { TAU_NATIVE_CAPTURE_DB: file },
        marker: "TAU_NATIVE_CAPTURE_REPLY:",
      });
    let port = open(),
      late = true,
      crashAfter = false,
      snapshots = 0,
      stale = 0;
    const prepare = (config = configuration) =>
      prepareReplicaBootstrap(
        { configuration: config, policies },
        {
          check: () => undefined,
          async observe() {
            const value = await port.request<
              { status: "ready" } | { status: "snapshot"; stamp: string; image: string }
            >({ action: "bootstrapObserve", scope: { ...scope, configuration: config } });
            if (value.status === "ready") return value;
            snapshots++;
            return { ...value, image: Buffer.from(value.image, "base64") };
          },
          createDriver: async image => new ReplicaDriver({}, Buffer.from(image)),
          async commit(input) {
            if (late) {
              late = false;
              await port.request({
                action: "write",
                sql: "UPDATE bootstrap_facts SET score=score+5 WHERE id=1;INSERT INTO bootstrap_facts VALUES(65,'concurrent-input',7,x'FE01',9007199254740993)",
              });
            }
            const result = await port.request<string | null>({
              action: "bootstrapCommit",
              scope,
              ...input,
              bytes: Buffer.from(input.bytes).toString("base64"),
              crashAfter,
            });
            if (result === null) stale++;
            return result;
          },
        }
      );
    try {
      await expect(prepare({ ...configuration, profileHash: "b".repeat(64) })).rejects.toThrow(
        "REPLICA_PROFILE_CHANGED"
      );
      await expect(prepare({ ...configuration, tables: ["contents"] })).rejects.toThrow(
        "REPLICA_CAPTURE_MIGRATION_REQUIRED"
      );
      expect(db.prepare("SELECT * FROM bootstrap_facts ORDER BY id").safeIntegers().all()).toEqual(
        original
      );
      await port.request({
        action: "unmanaged",
        sql: "CREATE TEMP TRIGGER fail_bootstrap BEFORE INSERT ON main.replica_capture_state BEGIN SELECT RAISE(ABORT,'bootstrap activation fault');END",
      });
      await expect(prepare()).rejects.toThrow("Native apply refused: 4");
      expect(stale).toBe(1);
      for (const name of [
        "replica_state",
        "replica_identity",
        "replica_rows",
        "replica_capture_state",
        "replica_capture_batches",
      ])
        expect(db.prepare(`SELECT * FROM ${name}`).all()).toEqual([]);
      expect(db.prepare("SELECT score FROM bootstrap_facts WHERE id=1").pluck().get()).toBe(5);
      expect(db.prepare("SELECT label FROM bootstrap_facts WHERE id=65").pluck().get()).toBe(
        "concurrent-input"
      );
      await db.backup(join(directory, "after-failed-activation.db"));
      await port.request({ action: "unmanaged", sql: "DROP TRIGGER fail_bootstrap" });
      crashAfter = true;
      await expect(prepare()).rejects.toThrow("exited 98");
      await port.close().catch(error => {
        if (!(error instanceof Error) || !error.message.includes("exited 98")) throw error;
      });
      await db.backup(join(directory, "after-commit-crash.db"));
      const committed = db.prepare("SELECT * FROM replica_state").get();
      const identities = db.prepare("SELECT * FROM replica_identity ORDER BY row_key").all();
      port = open();
      crashAfter = false;
      await port.request({
        action: "write",
        sql: "UPDATE bootstrap_facts SET score=score+1 WHERE id=1",
      });
      const pending = db
        .prepare("SELECT * FROM replica_capture_parts ORDER BY batch_id,part")
        .all();
      expect(pending).toHaveLength(1);
      await db.backup(join(directory, "before-retry.db"));
      await prepare();
      expect(db.prepare("SELECT * FROM replica_state").get()).toEqual(committed);
      expect(db.prepare("SELECT * FROM replica_identity ORDER BY row_key").all()).toEqual(
        identities
      );
      expect(
        db.prepare("SELECT * FROM replica_capture_parts ORDER BY batch_id,part").all()
      ).toEqual(pending);
      await db.backup(join(directory, "after-retry.db"));
      const planner = new CapturedSourcePlanner(
        {
          check: () => undefined,
          observe: () => port.request({ action: "observe", scope }),
          tail: input => nativeCaptureTail(port, configuration, input),
          async snapshot() {
            const value = await port.request<{ stamp: string; image: string }>({
              action: "snapshot",
            });
            return { ...value, image: Buffer.from(value.image, "base64") };
          },
          async inverse(receipt) {
            return Buffer.from(
              await port.request<string>({ action: "inverse", scope, receipt }),
              "base64"
            );
          },
          commit: input =>
            port.request({
              action: "convert",
              scope,
              ...input,
              bytes: Buffer.from(input.bytes).toString("base64"),
            }),
        },
        {
          configuration,
          policies,
          createDriver: bytes => new ReplicaDriver({}, Buffer.from(bytes)),
        }
      );
      try {
        expect((await planner.convert()).status).toBe("committed");
        expect((await planner.convert()).status).toBe("idle");
      } finally {
        await planner.close();
      }
      expect(db.prepare("SELECT COUNT(*) FROM replica_events").pluck().get()).toBe(1);
      expect(db.prepare("SELECT COUNT(*) FROM replica_capture_batches").pluck().get()).toBe(0);
      const event = decodeReplicaEvent(
        db.prepare("SELECT payload FROM replica_events").pluck().get() as Buffer,
        profile,
        { maxBytes: 64 * 1024 * 1024, maxMutations: 1000, maxDependencies: 1000 }
      );
      expect(event.mutations).toHaveLength(1);
      expect(event.mutations[0].row.table).toBe("bootstrap_facts");
      const target = new ReplicaIdentities(db).binding("bootstrap_facts", [
        { kind: "integer", value: "1" },
      ])!.ref.key;
      expect(event.mutations[0].row.key).toBe(target);
      expect(db.prepare("SELECT score FROM bootstrap_facts WHERE id=1").pluck().get()).toBe(6);
      expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
      expect(db.pragma("foreign_key_check")).toEqual([]);
      const report = {
        directory,
        snapshots,
        stale,
        rows: 65,
        events: 1,
        concurrentInputSeeded: true,
        originalBaselineAndNewQueuePreserved: true,
        constructionOnly: true,
        fullObjectiveComplete: false,
      };
      writeFileSync(join(directory, "summary.json"), JSON.stringify(report, null, 2));
      writeFileSync(
        resolve("../../output/replica-business/bootstrap-latest.json"),
        JSON.stringify(report, null, 2)
      );
    } finally {
      await port.close().catch(() => undefined);
      db.close();
    }
  },
  180000
);

for (const runtimeKind of ["node", "wasm"] as const)
  it.runIf(process.env.TAU_CAPTURE_REGISTRATION_STRESS === "1")(
    `普通原生首次基线保全失联行并接管旧周期，提交失败不改原件且重试不重复发布 ${runtimeKind}`,
    async () => {
      const wasm = runtimeKind === "wasm" ? await WasmReplicaRuntime.create() : undefined;
      const codecs = wasm ? mobileReplicaCodecs : desktopReplicaCodecs;
      const contentProjection = wasm ? mobileContentReplicaProjection : contentReplicaProjection;
      const directory = resolve("../../output/replica-business/recurrence-bootstrap", randomUUID());
      mkdirSync(directory, { recursive: true });
      const file = join(directory, "main.db"),
        db = new Database(file);
      db.exec(schema);
      db.exec(
        "INSERT INTO library_identity VALUES(1,'library','base',NULL,1);INSERT INTO schema_meta VALUES('local_generation','generation',1);"
      );
      const group = db
        .prepare(
          "INSERT INTO todo_group(title,create_time,update_time)VALUES('original-group',1,1)"
        )
        .run().lastInsertRowid;
      db.prepare(
        "INSERT INTO todo_item(id,group_id,title,type,create_time,update_time) VALUES(700,?,'original','recurring',100,100)"
      ).run(group);
      db.prepare(
        "INSERT INTO todo_recurrence(id,todo_item_id,type,interval,start_date,create_time,update_time) VALUES(800,700,'daily',1,?,400,500)"
      ).run(dateTime("2026-01-01") + 123);
      db.prepare(
        "INSERT INTO todo_recurrence_completion(recurrence_id,scheduled_date,completed_at,create_time) VALUES(800,?,800,700)"
      ).run(dateTime("2026-02-01") + 123);
      db.exec(
        "INSERT INTO flashcard_decks(id,name,create_time,update_time)VALUES(1,'old deck',1,1);INSERT INTO flashcards(id,deck_id,type,prompt,detail,data,due_time,review_count,status,create_time,update_time)VALUES(910,1,'qa','[]','[]','{}',100,9,'review',1,2);INSERT INTO flashcard_reviews(card_id,deck_id,rating,review_time,interval)VALUES(910,1,'easy',10,123)"
      );
      db.exec(
        "INSERT INTO cards(id,create_time,update_time,tags,content_id)VALUES(920,2,3,CAST(x'61FF0062' AS TEXT),999); INSERT INTO doc_task_group_names SELECT id,99,'lost birth' FROM todo_group; INSERT INTO doc_task_group_names SELECT id,create_time,'live birth' FROM todo_group;"
      );
      db.exec(
        "INSERT INTO cards(id,create_time,update_time,tags) VALUES(921,4,5,'[]');INSERT INTO walk_visits VALUES('card',921,100,7,0,1,1),('card',999,50,2,0,1,1)"
      );
      const oldDeck = JSON.stringify([
        { ref: { kind: "card", id: 999 }, reason: { type: "random" } },
        {
          ref: { kind: "card", id: 921 },
          reason: { type: "stale", days: 7 },
          future: { preserved: true },
        },
      ]);
      db.prepare("INSERT INTO walk_daily_decks VALUES('2026-01-01',?,2,1,1)").run(oldDeck);
      const legacyDoc = await createTestDocument(
        {
          title: "",
          bannerBg: "",
          bannerPosition: "center",
          content: [
            { type: "paragraph", collabId: "restored", children: [{ text: "preserved body" }] },
          ],
        },
        { documentId: "legacy-state", baselineId: "base", epoch: 0 }
      );
      const legacyBody = readNodeDocument(legacyDoc).content,
        legacyContracts = legacyDoc.getMap("node-tree:contracts").toJSON(),
        legacyState = Y.encodeStateAsUpdate(legacyDoc);
      legacyDoc.destroy();
      for (const [hash, contract] of Object.entries(legacyContracts))
        db.prepare("INSERT INTO content_contract_definitions VALUES(?,?)").run(
          hash,
          JSON.stringify(contract)
        );
      const legacyRevision = createHash("sha256")
        .update(JSON.stringify(legacyBody))
        .update("\n")
        .update(JSON.stringify(legacyContracts))
        .digest("hex");
      db.pragma("foreign_keys=OFF");
      db.prepare(
        "INSERT INTO content_documents(content_id,document_id,format_version,contract_ids,revision)VALUES(42,'legacy-state',4,?,?)"
      ).run(JSON.stringify(Object.keys(legacyContracts)), legacyRevision);
      db.prepare("INSERT INTO content_document_states VALUES(42,?,?,?)").run(
        legacyRevision,
        createHash("sha256").update(legacyState).digest("hex"),
        legacyState
      );
      // 此样本只有初始检查点，没有编辑历史；主行丢失前的空历史核验回执仍在。
      db.prepare("INSERT INTO content_document_history_receipts VALUES(42,?)").run(
        createHash("sha256").update(legacyState).digest("hex")
      );
      db.exec(
        "INSERT INTO entity_identities VALUES('content','legacy-content',42,100,NULL);INSERT INTO cards(id,create_time,update_time,tags,content_id)VALUES(922,100,100,'[]',42)"
      );
      db.exec(
        "INSERT INTO plugin_entities(id,plugin_id,kind,key,title,content_id,meta,create_time,update_time) VALUES(811,'arbitrary.legacy','note','original','local only',42,' {\"old\":true} ',1,1); INSERT INTO plugin_records(id,plugin_id,collection,data,create_time,update_time) VALUES('bad','arbitrary.legacy','values',CAST(X'80FF' AS TEXT),1,1); INSERT INTO plugin_links VALUES('old-link','arbitrary.legacy',811,'card','921',4,'source',0,'{}',1); INSERT INTO plugin_operations(plugin_id,entity,entity_id,action,payload,create_time) VALUES('arbitrary.legacy','plugin-entity','811','delete','{\"row\":{\"plugin_id\":\"arbitrary.legacy\",\"kind\":\"note\",\"meta\":{\"old\":true}}}',1)"
      );
      confirmPluginStorageReadOnly(db, ["arbitrary.legacy"]);
      db.pragma("foreign_keys=ON");
      const policies = { ...auditMainReplicationCatalog(readReplicationCatalog(db)).policies };
      db.exec(
        "INSERT INTO calendar_group(id,name,create_time,update_time)VALUES(1,'calendar-group',1,1);INSERT INTO calendar(id,title,color,group_id,create_time,update_time)VALUES(1,'calendar','blue',1,1,1);INSERT INTO calendar_event(id,calendar_id,title,start_date,create_time,update_time)VALUES(900,1,'original-arrangement',1,1,1)"
      );
      const profile = await compileReplicationProfile(
        readReplicationCatalog(db),
        { ...policies, ...replicaMetadataPolicies },
        async bytes => createHash("sha256").update(bytes).digest("hex")
      );
      const configuration: CapturedSourceConfiguration = {
        sourceId: "library",
        generation: "generation",
        epoch: "recurrence",
        actor: "native",
        profileHash: profile.hash,
        tables: mainReplicaCaptureTables(policies),
      };
      const scope = { database: "library", configuration };
      const port = nativeResourcePort(directory, join(directory, "native.log"), {
        test: "database::capture::tests::native_capture_ports",
        environment: { TAU_NATIVE_CAPTURE_DB: file },
        marker: "TAU_NATIVE_CAPTURE_REPLY:",
      });
      let observations = 0;
      const prepare = () =>
        prepareReplicaBootstrap(
          {
            configuration,
            policies,
            codecs,
            storeOptions: mainReplicaStoreOptions(policies, { content: contentProjection }),
          },
          {
            check: () => undefined,
            preparation: mainReplicaBootstrapPreparation("library", policies),
            async observe() {
              const value = await port.request<
                { status: "ready" } | { status: "snapshot"; stamp: string; image: string }
              >({ action: "bootstrapObserve", scope });
              observations++;
              return value.status === "ready"
                ? value
                : { ...value, image: Buffer.from(value.image, "base64") };
            },
            createDriver: async image =>
              wasm ? wasm.open(image) : new ReplicaDriver({}, Buffer.from(image)),
            commit: input =>
              port.request({
                action: "bootstrapCommit",
                scope,
                ...input,
                bytes: Buffer.from(input.bytes).toString("base64"),
              }),
          }
        );
      try {
        await port.request({
          action: "unmanaged",
          sql: "CREATE TEMP TRIGGER reject_initial_rule BEFORE INSERT ON main.replica_capture_state BEGIN SELECT RAISE(ABORT,'recurrence-baseline-failure'); END",
        });
        // SQLite changeset 安装将触发器拒绝报告为 SQLITE_ABORT；移除同一触发器后必须完整成功。
        await expect(prepare()).rejects.toThrow("Native apply refused: 4");
        for (const table of [
          "todo_recurrence_history",
          "todo_occurrence_override",
          "recovery_records",
          "local_recovery_records",
          "local_recovery_record_parts",
          "replica_state",
        ])
          expect(db.prepare(`SELECT * FROM ${table}`).all()).toEqual([]);
        expect(db.prepare("SELECT start_date FROM todo_recurrence").pluck().get()).toBe(
          dateTime("2026-01-01") + 123
        );
        expect(
          db.prepare("SELECT schedule_seed,review_count,due_time FROM flashcards").get()
        ).toEqual({ schedule_seed: null, review_count: 9, due_time: 100 });
        expect(db.prepare("SELECT id FROM cards ORDER BY id").pluck().all()).toEqual([
          920, 921, 922,
        ]);
        expect(db.prepare("SELECT id FROM contents").all()).toEqual([]);
        expect(
          db
            .prepare("SELECT hex(CAST(data AS BLOB)) FROM plugin_records WHERE id='bad'")
            .pluck()
            .get()
        ).toBe("80FF");
        expect(db.prepare("SELECT items FROM walk_daily_decks").pluck().get()).toBe(oldDeck);
        expect(
          db.prepare("SELECT group_created_at FROM doc_task_group_names ORDER BY 1").pluck().all()
        ).toEqual([1, 99]);
        await port.request({ action: "unmanaged", sql: "DROP TRIGGER reject_initial_rule" });
        await prepare();
        expect(db.prepare("SELECT id FROM cards ORDER BY id").pluck().all()).toEqual([921, 922]);
        expect(
          JSON.parse(
            db.prepare("SELECT content FROM content_snapshots WHERE id=42").pluck().get() as string
          )
        ).toEqual(legacyBody);
        expect(
          db.prepare("SELECT state FROM content_document_states WHERE content_id=42").pluck().get()
        ).toEqual(Buffer.from(legacyState));
        expect(db.prepare("SELECT entity_id,seen_count FROM walk_visits").all()).toEqual([
          { entity_id: 921, seen_count: 7 },
        ]);
        expect(db.prepare("SELECT items,cursor FROM walk_daily_decks").get()).toEqual({
          items: JSON.stringify([JSON.parse(oldDeck)[1]]),
          cursor: 1,
        });
        const readerFile = join(directory, "logical-read.db");
        await db.backup(readerFile);
        const readerDriver = new ReplicaDriver({}, readerFile);
        const reader = await ReplicaStore.open(
          readerDriver,
          { source: "library", epoch: "recurrence", actor: "native" },
          policies,
          undefined,
          undefined,
          codecs,
          mainReplicaStoreOptions(policies, { content: contentProjection })
        );
        let logical;
        try {
          logical = reader
            .checkpoint()
            .rows.filter(row =>
              ["cards", "walk_visits", "walk_daily_decks"].includes(row.ref.table)
            );
        } finally {
          reader.close();
          if (readerDriver.db.open) readerDriver.db.close();
        }
        const target = new ReplicaIdentities(db).binding("cards", [
          { kind: "integer", value: "921" },
        ])!.ref;
        const visit = logical.find(row => row.ref.table === "walk_visits")!;
        expect(
          Object.values(visit.fields)
            .map(field => field.value)
            .find(value => value.kind === "reference")
        ).toEqual({ kind: "reference", target });
        const deck = logical.find(row => row.ref.table === "walk_daily_decks")!;
        expect(
          Object.values(deck.fields)
            .flatMap(field => (field.value.kind === "values" ? (field.value.references ?? []) : []))
            .map(ref => ref.target)
        ).toEqual([target]);
        expect(
          db.prepare("SELECT group_created_at FROM doc_task_group_names").pluck().all()
        ).toEqual([1]);
        const archive = new RecoveryRowStore(db, "library", new Set());
        const localArchive = new RecoveryRowStore(db, "library", new Set(), "local");
        const localPackets = (
          db.prepare("SELECT id FROM local_recovery_records").pluck().all() as string[]
        ).map(id => localArchive.read(id));
        const oldRecord = localPackets.find(packet => packet.header.table === "plugin_records")!;
        expect(
          oldRecord.values[oldRecord.header.columns.findIndex(column => column.name === "data")]
        ).toEqual({ type: "text", bytes: Uint8Array.of(0x80, 0xff) });
        expect(db.prepare("SELECT meta FROM plugin_entities WHERE id=811").pluck().get()).toBe(
          ' {"old":true} '
        );
        expect(db.prepare("SELECT id FROM plugin_links WHERE id='old-link'").pluck().get()).toBe(
          "old-link"
        );
        expect(
          db
            .prepare(
              "SELECT 1 FROM replica_identity WHERE table_name IN('plugin_entities','plugin_records','plugin_links','plugin_operations')"
            )
            .all()
        ).toEqual([]);
        const originals = (
          db.prepare("SELECT id FROM recovery_records").pluck().all() as string[]
        ).map(id => archive.read(id));
        expect(originals.find(row => row.header.table === "cards")?.values[3]).toEqual({
          type: "text",
          bytes: Uint8Array.of(97, 255, 0, 98),
        });
        expect(db.pragma("foreign_key_check")).toEqual([]);
        expect(
          db
            .prepare(
              "SELECT series_id,rule_create_time,rule_update_time FROM todo_recurrence_history"
            )
            .get()
        ).toEqual({
          series_id: "recurrence:800:400",
          rule_create_time: 400,
          rule_update_time: 500,
        });
        expect(
          JSON.parse(
            db.prepare("SELECT state_json FROM todo_occurrence_override").pluck().get() as string
          )
        ).toMatchObject({ completedAt: 800, completionCreatedAt: 700 });
        expect(
          JSON.parse(db.prepare("SELECT schedule_seed FROM flashcards").pluck().get() as string)
        ).toMatchObject({ version: 1, reviewCount: 9, dueTime: 100 });
        expect(db.prepare("SELECT interval,schedule_version FROM flashcard_reviews").get()).toEqual(
          {
            interval: 123,
            schedule_version: null,
          }
        );
        const before = db.prepare("SELECT * FROM recovery_records ORDER BY id").all();
        expect(before.length).toBeGreaterThan(0);
        await prepare();
        expect(observations).toBe(3);
        expect(
          db.prepare("SELECT title FROM calendar_event_records WHERE id=900").pluck().get()
        ).toBe("original-arrangement");
        expect(db.prepare("SELECT title FROM calendar_event WHERE id=900").pluck().get()).toBe(
          "original-arrangement"
        );
        expect(db.prepare("SELECT * FROM recovery_records ORDER BY id").all()).toEqual(before);
        expect(db.prepare("SELECT count(*) FROM replica_outbox").pluck().get()).toBe(0);
      } finally {
        await port.close();
        db.close();
      }
    },
    120000
  );

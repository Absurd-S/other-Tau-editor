import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import wasmUrl from "@sqlite.org/sqlite-wasm/sqlite3.wasm?url";
import { ReplicaStore } from "@tau/database-replication/store";
import { auditMainReplicationCatalog } from "@tau/db-schema/main-replication";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { mainReplicaStoreOptions } from "@tau/database-replication/main/storage";
import {
  recoverMainReplicaProfilePath,
  describeMainReplicaSchemaHistory,
} from "@tau/database-replication/main/profile-material";
import { mobileReplicaCodecs } from "../../src/services/replica-codecs";
import { mobileContentReplicaProjection } from "../../src/services/replica-content-projection";
import SCHEMA_REVISION from "@tau/db-schema/schema/main-version.json";
import type { CapturedSourceConfiguration } from "@tau/database-replication/captured-source";
import type { ReplicaDataScope } from "@tau/database-replication/transport";
import type { TablePolicy, ReplicationProfile } from "@tau/db-schema/replication";
import { Buffer } from "@tau/database-replication/bytes";
import {
  upgradeReplicaReferenceStorage,
  completeReplicaMetadataStorage,
  replicaMetadataStorageReady,
} from "@tau/database-replication/metadata-maintenance";

export interface FilePlanningFixture {
  bytes: number;
  sha256: string;
  tables: string[];
  coldReplay?: boolean;
  metadataUpgrade?: {
    configuration: { source: string; epoch: string; actor: string };
    policies: Record<string, TablePolicy>;
    schemaSql?: string;
    previousProfiles?: readonly ReplicationProfile[];
    compactMetadata?: boolean;
  };
}

self.onmessage = ({ data }: MessageEvent<FilePlanningFixture>) => {
  void run(data).catch(error =>
    self.postMessage({ error: error instanceof Error ? error.message : String(error) })
  );
};
async function run(data: FilePlanningFixture) {
  const runtime = await WasmReplicaRuntime.create({
    wasmUrl,
    planningDirectory: `tau-replica-plan-${crypto.randomUUID().replaceAll("-", "")}`,
  });
  const chunks = async function* () {
    const response = await fetch("/replica-planning-image", { cache: "no-store" });
    if (!response.ok || !response.body) throw new Error("planning input unavailable");
    const reader = response.body.getReader();
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) return;
        // 分片边界不与SQLite页或头对齐，验证接纳不依赖网络分包。
        for (let at = 0; at < next.value.length; at += 65521)
          yield next.value.subarray(at, at + 65521);
      }
    } finally {
      await reader.cancel();
      reader.releaseLock();
    }
  };
  let driver: ReturnType<typeof runtime.open> | undefined;
  let store: ReplicaStore | undefined;
  const started = performance.now();
  const phase = (phase: string) =>
    console.info(
      "[replica-file-planning:phase] " +
        JSON.stringify({ phase, elapsedMs: performance.now() - started })
    );
  try {
    phase("corrupt-import");
    let corruptRejected = false;
    try {
      await runtime.openFile(chunks(), { ...data, sha256: "0".repeat(64) });
    } catch {
      corruptRejected = true;
    }
    if (!corruptRejected || runtime.planningPool?.getFileCount())
      throw new Error("corrupt import leaked a planning file");
    phase("valid-import");
    driver = await runtime.openFile(chunks(), data);
    let busyRejected = false;
    try {
      await runtime.closePlanningFiles();
    } catch {
      busyRejected = true;
    }
    if (!busyRejected) throw new Error("active planner could be removed");
    const imported = driver;
    const counts = data.tables.map(table => ({
      table,
      rows: String(
        imported.db
          .prepare(`SELECT count(*) FROM "${table.replaceAll('"', '""')}"`)
          .pluck()
          .get()
      ),
    }));
    phase("physical-integrity");
    const integrity = driver.db.pragma("integrity_check", { simple: true });
    const foreignKeys = driver.db.pragma("foreign_key_check");
    const fork = driver.fork();
    try {
      fork.db.exec("CREATE TABLE file_probe(id INTEGER PRIMARY KEY,value TEXT)");
      fork.start(["file_probe"]);
      fork.db.transaction(() => fork.db.exec("INSERT INTO file_probe VALUES(1,'独立规划')"))();
      const delta = fork.take();
      const receiver = driver.fork();
      try {
        receiver.db.exec("CREATE TABLE file_probe(id INTEGER PRIMARY KEY,value TEXT)");
        receiver.db.transaction(() => receiver.apply(delta))();
        if (receiver.db.prepare("SELECT value FROM file_probe").pluck().get() !== "独立规划")
          throw new Error("file-backed changeset lost its original value");
      } finally {
        receiver.close();
      }
      if (driver.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='file_probe'").get())
        throw new Error("planning fork changed its source");
      if (fork.db.prepare("SELECT value FROM file_probe").pluck().get() !== "独立规划")
        throw new Error("planning fork lost its transaction");
    } finally {
      fork.close();
    }
    let coldReplay:
      | { elapsedMs: number; retainedEvents: number; retainedOutbox: number }
      | undefined;
    let metadataUpgrade: { timings: Record<string, number>; image: string } | undefined;
    if (data.metadataUpgrade) {
      const db = driver.db,
        input = data.metadataUpgrade,
        timings: Record<string, number> = {};
      let last = performance.now();
      if (input.schemaSql) db.exec(input.schemaSql);
      phase("reference-layout");
      db.transaction(() => upgradeReplicaReferenceStorage(db)).immediate();
      timings.referenceLayout = performance.now() - last;
      last = performance.now();
      phase("row-witnesses");
      store = await ReplicaStore.open(
        driver,
        input.configuration,
        input.policies,
        undefined,
        undefined,
        mobileReplicaCodecs,
        {
          previousProfiles: input.previousProfiles,
          compactMetadata: input.compactMetadata === false ? false : undefined,
        }
      );
      timings.rowWitnesses = performance.now() - last;
      last = performance.now();
      phase("complete-storage");
      db.transaction(() => completeReplicaMetadataStorage(db)).immediate();
      timings.completeStorage = performance.now() - last;
      if (
        !replicaMetadataStorageReady(db) ||
        db.pragma("integrity_check", { simple: true }) !== "ok" ||
        (db.pragma("foreign_key_check") as unknown[]).length
      )
        throw new Error("metadata benchmark did not complete its storage contract");
      metadataUpgrade = { timings, image: Buffer.from(db.serialize()).toString("base64") };
      phase("metadata-upgrade-complete");
    }
    if (data.coldReplay) {
      const db = driver.db,
        configuration = JSON.parse(
          db
            .prepare("SELECT configuration FROM replica_capture_state WHERE id='main'")
            .pluck()
            .get() as string
        ) as CapturedSourceConfiguration,
        path = JSON.parse(
          db
            .prepare("SELECT value FROM schema_meta WHERE key='replica:profile-path'")
            .pluck()
            .get() as string
        ) as { steps: ReplicaDataScope[] },
        origin = path.steps[0];
      if (!origin) throw new Error("cold benchmark profile origin absent");
      const anchor = {
          ...configuration,
          profileHash: origin.profile,
          schemaRevision: origin.schemaRevision,
          dataScope: origin,
        },
        audit = auditMainReplicationCatalog(readReplicationCatalog(db));
      if (audit.issues.length) throw new Error("cold benchmark declaration incomplete");
      const events = () =>
          db.prepare("SELECT id,hex(payload) AS payload FROM replica_events ORDER BY id").all(),
        outbox = () => db.prepare("SELECT event_id FROM replica_outbox ORDER BY event_id").all(),
        originalEvents = events(),
        originalOutbox = outbox(),
        coldStarted = performance.now();
      phase("cold-replay");
      store = await ReplicaStore.open(
        driver,
        { source: configuration.sourceId, epoch: configuration.epoch, actor: configuration.actor },
        audit.policies,
        undefined,
        undefined,
        mobileReplicaCodecs,
        {
          ...mainReplicaStoreOptions(audit.policies, { content: mobileContentReplicaProjection }),
          initialization: "resume",
          eventWindow: false,
          resolvePreviousProfiles: async (database, profile) =>
            (await recoverMainReplicaProfilePath(database, anchor, profile, SCHEMA_REVISION))
              .previousProfiles,
          schemaHistory: async (database, profile) =>
            (await describeMainReplicaSchemaHistory(database, anchor, profile, SCHEMA_REVISION))
              ?.bytes,
        }
      );
      store.reconcile();
      coldReplay = {
        elapsedMs: performance.now() - coldStarted,
        retainedEvents: originalEvents.length,
        retainedOutbox: originalOutbox.length,
      };
      phase("cold-replay-complete");
      if (
        JSON.stringify(events()) !== JSON.stringify(originalEvents) ||
        JSON.stringify(outbox()) !== JSON.stringify(originalOutbox)
      )
        throw new Error("cold benchmark changed original event or outbox material");
      if (
        db.pragma("integrity_check", { simple: true }) !== "ok" ||
        JSON.stringify(db.pragma("foreign_key_check")) !== JSON.stringify(foreignKeys)
      )
        throw new Error("cold benchmark damaged physical constraints");
    }
    const memoryBytes = runtime.sqlite.wasm.heap8u().buffer.byteLength;
    if (store) store.close();
    else driver.close();
    store = undefined;
    driver = undefined;
    if (runtime.planningFiles || runtime.planningPool?.getFileCount())
      throw new Error("closed planner retained a database file");
    await runtime.closePlanningFiles();
    phase("complete");
    self.postMessage({
      result: {
        counts,
        integrity,
        foreignKeys,
        corruptRejected,
        wasmHeapAllocatedBytes: memoryBytes,
        busyRejected,
        elapsedMs: performance.now() - started,
        coldReplay,
        metadataUpgrade,
        filesAfterClose: 0,
      },
    });
  } catch (error) {
    if (store) store.close();
    else driver?.close();
    await runtime.closePlanningFiles();
    self.postMessage({ error: error instanceof Error ? error.message : String(error) });
  }
}

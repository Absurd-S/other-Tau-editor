import wasmUrl from "@sqlite.org/sqlite-wasm/sqlite3.wasm?url";
import { Buffer } from "@tau/database-replication/bytes";
import type { CapturedSourceConfiguration } from "@tau/database-replication/captured-source";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import {
  describeMainReplicaSchemaHistory,
  recoverMainReplicaProfilePath,
} from "@tau/database-replication/main/profile-material";
import { mainReplicaStoreOptions } from "@tau/database-replication/main/storage";
import {
  completeReplicaMetadataStorage,
  replicaMetadataStorageReady,
} from "@tau/database-replication/metadata-maintenance";
import { ReplicaStore } from "@tau/database-replication/store";
import type { ReplicaDataScope } from "@tau/database-replication/transport";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { auditMainReplicationCatalog } from "@tau/db-schema/main-replication";
import type { ReplicationProfile, TablePolicy } from "@tau/db-schema/replication";
import SCHEMA_REVISION from "@tau/db-schema/schema/main-version.json";
import { mobileReplicaCodecs } from "../../src/services/replica-codecs";
import { mobileContentReplicaProjection } from "../../src/services/replica-content-projection";

import { installNativeVfs } from "../../src/services/replica-worker/native-vfs";
import { nativeFileCall, type StorageLease } from "../../src/services/replica-worker/native-files";
import { openPlanningStorage } from "../../src/services/replica-worker/storage";
import { ReplicaDiagnostics } from "@tau/database-replication/diagnostics";
export interface FilePlanningFixture {
  lease?: StorageLease;
  auto?: boolean;
  bytes: number;
  sha256: string;
  tables: string[];
  coldReplay?: boolean;
  metadataUpgrade?: {
    configuration: { source: string; epoch: string; actor: string };
    policies: Record<string, TablePolicy>;
    schemaSql?: string;
    previousProfiles?: readonly ReplicationProfile[];
  };
}

self.onmessage = ({ data }: MessageEvent<FilePlanningFixture>) => {
  void run(data).catch(error =>
    self.postMessage({ error: error instanceof Error ? error.message : String(error) })
  );
};
async function run(data: FilePlanningFixture) {
  const traffic = { count: 0, bytes: 0, writeBytes: 0, readBytes: 0 };
  if (data.lease) {
    // 专用测量 Worker 统计每次真实传输的二进制负载，包含最后一次日志采样后的操作。
    const send = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.send = function (body) {
      Reflect.apply(send, this, [body]);
      if (this.responseType !== "arraybuffer") return;
      traffic.count++;
      if (body instanceof ArrayBuffer || ArrayBuffer.isView(body))
        traffic.writeBytes += body.byteLength;
      if (this.response instanceof ArrayBuffer) traffic.readBytes += this.response.byteLength;
      traffic.bytes = traffic.writeBytes + traffic.readBytes;
    };
    FileSystemDirectoryHandle.prototype.getFileHandle = async () => {
      throw new DOMException("blocked", "SecurityError");
    };
    if (self.crossOriginIsolated || typeof SharedArrayBuffer !== "undefined")
      throw new Error("expected a non-isolated worker");
  }
  const diagnostics = new ReplicaDiagnostics({
    source: "fixture",
    actor: "files",
    epoch: "fixture",
  });
  const lease = data.lease;
  const runtime =
    lease && !data.auto
      ? await WasmReplicaRuntime.create({
          wasmUrl,
          install: sqlite => installNativeVfs(sqlite, nativeFileCall(lease, diagnostics)),
        })
      : (
          await openPlanningStorage(
            {
              database: "library",
              configuration: {
                sourceId: "fixture",
                generation: "generation",
                actor: "files",
                epoch: "fixture",
                profileHash: "0".repeat(64),
                tables: [],
              },
            },
            async <T>() => {
              if (!lease) throw new Error("Unexpected fallback");
              return lease as T;
            },
            diagnostics
          )
        ).runtime;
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
      fork.db.exec("BEGIN; DELETE FROM file_probe; ROLLBACK");
      fork.startDelta(["file_probe"]);
      fork.db.exec("INSERT INTO file_probe VALUES(2,'流式验证')");
      const parts: Uint8Array[] = [];
      fork.writeDelta(bytes => parts.push(bytes.slice()));
      let seen = 0;
      fork.visitChanges(
        limit => {
          const part = parts.shift();
          if (!part) return new Uint8Array();
          if (part.length > limit) parts.unshift(part.subarray(limit));
          return part.subarray(0, limit);
        },
        row => {
          if (row.newValues[1] === "流式验证") seen++;
        }
      );
      if (seen !== 1) throw new Error("stream failed");
      if (data.tables.includes("todo_item") && data.tables.includes("plugin_records")) {
        const sum = driver.db
          .prepare(
            "SELECT count(*) FROM todo_item t JOIN content_document_states c ON t.description_content_id=c.content_id JOIN todo_group g ON g.id=t.group_id WHERE g.is_archived=0"
          )
          .pluck()
          .get();
        if (!Number(sum)) throw new Error("relation check failed");
      }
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
        traffic,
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

import { DocumentHistoryStore } from "@tau/collaboration";
import { canonicalJson, type TablePolicy } from "@tau/db-schema/replication";
import { mainReplicaStorageTypes } from "@tau/db-schema/main-replication";
import { mainReplicaRootContributor } from "@tau/database-replication/main/retention-roots";
import {
  readContentCacheDocument,
  readContentCacheRoots,
} from "@tau/database-replication/main/content-cache-roots";
import type { PlannedReplicaRetention } from "@tau/database-replication/planned-endpoint";
import type { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { bytesHash } from "@tau/database-replication/transport";
import { Buffer } from "@tau/database-replication/bytes";
import { observeMobileReplicaFileSnapshot } from "./replica-file-snapshot";
import type { MobileCaptureScope, ReplicaInvoke } from "./replica-capture";
import type { MobileReplicaLiveRoots, MobileReplicaResourcePins } from "./replica-worker/protocol";

export interface MobileReplicaRetentionPorts {
  live(): Promise<MobileReplicaLiveRoots>;
  pins(): Promise<MobileReplicaResourcePins>;
}
export async function prepareMobileReplicaRetention(
  scope: MobileCaptureScope,
  expected: string,
  policies: Readonly<Record<string, TablePolicy>>,
  runtime: WasmReplicaRuntime,
  transport: ReplicaInvoke,
  ports: MobileReplicaRetentionPorts
): Promise<PlannedReplicaRetention> {
  const waiting = (): PlannedReplicaRetention => ({
    local: { read: () => ({ complete: false, roots: [] }) },
    valid: async () => false,
    close: async () => {},
  });
  const pins = await ports.pins(),
    live = await ports.live();
  if (!pins.complete || pins.stamp !== expected) return waiting();
  const opened = await observeMobileReplicaFileSnapshot(
    scope,
    "retention",
    runtime,
    () => undefined,
    transport
  );
  if (opened.status !== "snapshot" || !opened.retention)
    throw new Error("REPLICA_SNAPSHOT_INVALID: 缓存见证未打开");
  const { driver, retention } = opened;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    try {
      driver.close();
    } finally {
      await retention.release();
    }
  };
  try {
    if (retention.mainStamp !== expected) {
      await close();
      return waiting();
    }
    const { db } = driver;
    const history = new DocumentHistoryStore({
      exec() {
        throw new Error("REPLICA_ROOTS_READONLY");
      },
      all: <Row>(sql: string, ...values: (string | number | Uint8Array)[]) =>
        db.prepare(sql).all(...values) as Row[],
    });
    const cached = readContentCacheRoots(
      { db, history, load: id => readContentCacheDocument(db, id) },
      []
    );
    const local = mainReplicaRootContributor(mainReplicaStorageTypes(policies), {
      resources: () => pins,
      content: {
        read: () => ({
          complete: cached.complete && live.complete,
          roots: [...cached.roots, ...live.roots],
        }),
      },
    });
    return {
      local,
      close,
      transition: input =>
        retention.transition(input, bytesHash(Buffer.from(canonicalJson([...pins.ids].sort())))),
      async valid() {
        const current = await ports.live(),
          latest = await ports.pins();
        return (
          current.complete &&
          current.stamp === live.stamp &&
          latest.complete &&
          latest.stamp === expected &&
          canonicalJson(latest.ids) === canonicalJson(pins.ids) &&
          (await retention.valid())
        );
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { ReplicaStore } from "@tau/database-replication/store";
import { bytesHash } from "@tau/database-replication/transport";
import { Buffer } from "@tau/database-replication/bytes";
import { standardReplicaCodecs } from "@tau/collaboration/replication";
import type { TablePolicy } from "@tau/db-schema/replication";
import { prepareMobileReplicaRetention } from "../../src/services/replica-retention";
import type { ReplicaInvoke, MobileCaptureScope } from "../../src/services/replica-capture";
import wasmUrl from "@sqlite.org/sqlite-wasm/sqlite3.wasm?url";

self.onmessage = async ({
  data,
}: {
  data: {
    main: number[];
    cache: number[];
    policies: Record<string, TablePolicy>;
    declarations: Record<string, TablePolicy>;
    profile: string;
  };
}) => {
  try {
    const runtime = await WasmReplicaRuntime.create({
        wasmUrl,
        planningDirectory: `tau-replica-plan-${crypto.randomUUID().replaceAll("-", "")}`,
      }),
      driver = runtime.open(Uint8Array.from(data.main));
    const store = await ReplicaStore.open(
      driver,
      { source: "private-materials", epoch: "epoch", actor: "wasm" },
      data.policies,
      undefined,
      undefined,
      standardReplicaCodecs,
      { protocolEpoch: 2, compatibleReadEpochs: [1] }
    );
    const original = bytesHash(driver.db.serialize()),
      image = Buffer.from(data.cache),
      id = crypto.randomUUID();
    let nativeValid = true,
      liveStamp = "live",
      released = 0,
      badHash = false;
    const scope = {
      database: "library",
      configuration: {
        sourceId: "private-materials",
        generation: "generation",
        epoch: "epoch",
        actor: "wasm",
        profileHash: data.profile,
        tables: [],
      },
    } satisfies MobileCaptureScope;
    const transport: ReplicaInvoke = async <T>(command: string, args: { payload: unknown }) => {
      const payload = args.payload as Record<string, unknown>;
      let value: unknown;
      if (command === "replica_snapshot_open")
        value = {
          status: "snapshot",
          id,
          stamp: "cache-token",
          mainStamp: "main-token",
          bytes: image.length,
          sha256: badHash ? "0".repeat(64) : bytesHash(image),
        };
      else if (command === "replica_snapshot_read")
        value = {
          offset: payload.offset,
          bytes: image
            .subarray(Number(payload.offset), Number(payload.offset) + Number(payload.length))
            .toString("base64"),
        };
      else if (command === "replica_snapshot_check") value = { valid: nativeValid };
      else if (command === "replica_snapshot_release") {
        released++;
        value = undefined;
      } else throw new Error("意外的原生写入");
      return value as T;
    };
    const ports = {
      pins: async () => ({ complete: true, stamp: "main-token", ids: [] }),
      live: async () => ({ complete: true, stamp: liveStamp, roots: [] }),
    };
    let result: unknown;
    try {
      const proof = await prepareMobileReplicaRetention(
        scope,
        "main-token",
        data.declarations,
        runtime,
        transport,
        ports
      );
      let complete, rootIds, validBefore, liveChanged, nativeChanged;
      try {
        const roots = store.retentionRoots("resource_blobs", proof.local);
        complete = roots.complete;
        rootIds = roots.roots.map(ref => JSON.parse(ref.key)[0][1].values[0].value);
        validBefore = await proof.valid();
        liveStamp = "new-input";
        liveChanged = await proof.valid();
        liveStamp = "live";
        nativeValid = false;
        nativeChanged = await proof.valid();
      } finally {
        await proof.close();
      }
      badHash = true;
      let corruptRejected = false;
      try {
        const unexpected = await prepareMobileReplicaRetention(
          scope,
          "main-token",
          data.declarations,
          runtime,
          transport,
          ports
        );
        await unexpected.close();
      } catch {
        corruptRejected = true;
      }
      result = {
        complete,
        rootIds,
        validBefore,
        liveChanged,
        nativeChanged,
        released,
        corruptRejected,
        mainUnchanged: bytesHash(driver.db.serialize()) === original,
        filesAfterClose: runtime.planningFiles,
      };
    } finally {
      store.close();
      await runtime.closePlanningFiles();
    }
    self.postMessage({ ok: true, value: result });
  } catch (error) {
    self.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) });
  }
};

import type { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { replicaDiagnosticId } from "@tau/database-replication/diagnostics";
import { Buffer } from "@tau/database-replication/bytes";
import type { ReplicaDriver } from "@tau/database-replication/driver";
import type {
  ReplicaResourceGcTransition,
  ReplicaResourceGcTransitionResult,
} from "@tau/database-replication/resource-gc-participant";
import type { MobileCaptureScope, ReplicaInvoke } from "./replica-capture";
import { trackLibraryRequest } from "./ipc-requests";

export const replicaPlanningDirectory = (scope: MobileCaptureScope) =>
  `tau-replica-plan-${replicaDiagnosticId(JSON.stringify([scope.database, scope.configuration.generation]))}`;

export async function openMobileReplicaFileSnapshot(
  scope: MobileCaptureScope,
  purpose: "capture" | "receive",
  runtime: WasmReplicaRuntime,
  check: () => void,
  transport: ReplicaInvoke
): Promise<{ stamp: string; driver: ReplicaDriver }> {
  const result = await observeMobileReplicaFileSnapshot(scope, purpose, runtime, check, transport);
  if (result.status !== "snapshot") throw new Error("REPLICA_SNAPSHOT_INVALID: 原生捕获快照未打开");
  return result;
}

/** 原生只交付所属作用域的不可变字节；WASM副本通过原CAS水位提交。 */
export async function observeMobileReplicaFileSnapshot(
  scope: MobileCaptureScope,
  purpose: "bootstrap" | "capture" | "receive" | "upgrade" | "retention",
  runtime: WasmReplicaRuntime,
  check: () => void,
  transport: ReplicaInvoke
): Promise<
  | { status: "ready" }
  | {
      status: "snapshot";
      stamp: string;
      driver: ReplicaDriver;
      retention?: {
        mainStamp: string;
        valid(): Promise<boolean>;
        release(): Promise<unknown>;
        transition(
          input: ReplicaResourceGcTransition,
          pins: string
        ): Promise<ReplicaResourceGcTransitionResult>;
      };
    }
> {
  const frozen = structuredClone(scope);
  const request = async <T>(command: string, payload: unknown) => {
    check();
    const value = await trackLibraryRequest(transport<T>(command, { payload }), command);
    check();
    return value;
  };
  check();
  const result = await trackLibraryRequest(
    transport<{
      status: string;
      id: string;
      stamp: string;
      bytes: number;
      sha256: string;
      mainStamp?: string;
    }>("replica_snapshot_open", { payload: { scope: frozen, purpose } }),
    "replica_snapshot_open"
  );
  if (purpose === "bootstrap" && result?.status === "ready") {
    check();
    return { status: "ready" };
  }
  if (
    !result ||
    result.status !== "snapshot" ||
    typeof result.id !== "string" ||
    !/^[a-f0-9-]{36}$/.test(result.id)
  )
    throw new Error("REPLICA_SNAPSHOT_INVALID: 原生快照身份无效");
  const release = () =>
    trackLibraryRequest(
      transport("replica_snapshot_release", { payload: { scope: frozen, id: result.id } }),
      "replica_snapshot_release"
    );
  let driver: ReplicaDriver | undefined;
  let failed = false;
  let failure: unknown;
  try {
    check();
    if (
      typeof result.stamp !== "string" ||
      !result.stamp ||
      result.stamp.length > 1024 ||
      !Number.isSafeInteger(result.bytes) ||
      result.bytes < 512 ||
      result.bytes % 512 ||
      typeof result.sha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(result.sha256)
    )
      throw new Error("REPLICA_SNAPSHOT_INVALID: 原生快照描述无效");
    if (
      purpose === "retention" &&
      (typeof result.mainStamp !== "string" || !result.mainStamp || result.mainStamp.length > 1024)
    )
      throw new Error("REPLICA_SNAPSHOT_INVALID: 原主库见证无效");
    const chunks = async function* () {
      for (let offset = 0; offset < result.bytes;) {
        const length = Math.min(512 * 1024, result.bytes - offset);
        const part = await request<{ offset: number; bytes: string }>("replica_snapshot_read", {
          scope: frozen,
          id: result.id,
          offset,
          length,
        });
        if (
          !part ||
          part.offset !== offset ||
          typeof part.bytes !== "string" ||
          part.bytes.length > Math.ceil(length / 3) * 4
        )
          throw new Error("REPLICA_SNAPSHOT_INVALID: 原生分片超出读取范围");
        const bytes = Buffer.from(part.bytes, "base64");
        if (bytes.length !== length) throw new Error("REPLICA_SNAPSHOT_INVALID: 原生分片不完整");
        offset += bytes.length;
        yield bytes;
      }
    };
    driver = await runtime.openFile(chunks(), result);
    check();
  } catch (error) {
    driver?.close();
    failed = true;
    failure = error;
  }
  try {
    if (purpose !== "retention" || failed) await release();
  } catch (error) {
    driver?.close();
    if (!failed) {
      failed = true;
      failure = error;
    }
  }
  if (failed) throw failure;
  if (!driver) throw new Error("REPLICA_SNAPSHOT_INVALID: 规划快照未打开");
  try {
    check();
    return {
      status: "snapshot",
      stamp: result.stamp,
      driver,
      ...(purpose === "retention"
        ? {
            retention: {
              mainStamp: result.mainStamp!,
              release,
              async transition(input: ReplicaResourceGcTransition, pins: string) {
                const reply = await request<ReplicaResourceGcTransitionResult>(
                  "replica_resource_gc",
                  {
                    witness: {
                      scope: frozen,
                      id: result.id,
                      stamp: result.stamp,
                      mainStamp: result.mainStamp,
                    },
                    action: input.action,
                    plan: Buffer.from(input.plan).toString("base64"),
                    roots: input.roots,
                    pins,
                  }
                );
                if (
                  !reply ||
                  typeof reply.applied !== "boolean" ||
                  (reply.applied &&
                    (!["observed", "held", "released"].includes(reply.phase) ||
                      typeof reply.held !== "boolean" ||
                      typeof reply.token !== "string" ||
                      !reply.token))
                )
                  throw new Error("REPLICA_RESOURCE_GC_INVALID: 原生参与回执无效");
                return reply;
              },
              async valid() {
                return (
                  (
                    await request<{ valid: boolean }>("replica_snapshot_check", {
                      scope: frozen,
                      id: result.id,
                      stamp: result.stamp,
                      mainStamp: result.mainStamp,
                    })
                  ).valid === true
                );
              },
            },
          }
        : {}),
    };
  } catch (error) {
    driver.close();
    if (purpose === "retention") await release();
    throw error;
  }
}

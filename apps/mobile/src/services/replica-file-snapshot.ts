import type { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import {
  replicaDiagnosticId,
  type ReplicaDiagnostics,
} from "@tau/database-replication/diagnostics";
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

type ReceiptPort = (
  expected: string,
  context: string,
  save?: string
) => Promise<{ status: "saved" | "hit" | "miss" | "stale"; material?: string }>;
const receiptPorts = new WeakMap<object, ReceiptPort>();

// 同一会话只保留最新的已确认提交，摘要工作不占用规划队列。
export function createPageReceipts(diagnostics?: ReplicaDiagnostics) {
  const report = (reason: string, started: number) =>
    diagnostics?.emit("plan", "summary", {
      step: "fact-receipt",
      role: "source",
      reason,
      durationMs: Date.now() - started,
    });
  let queuedAt: number | undefined;
  type Watermark = { token: string; settled: boolean };
  let saved: Watermark | undefined;
  let pending: (Watermark & { run: () => Promise<void> }) | undefined;
  const covers = (prior: Watermark | undefined, next: Watermark) =>
    prior?.token === next.token && (prior.settled || !next.settled);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let writing = false;
  let lastStarted: number | undefined;
  let requested = false;
  const arm = () => {
    clearTimeout(timer);
    if (pending && covers(saved, pending)) pending = undefined;
    if (!pending) {
      queuedAt = undefined;
      requested = false;
      return;
    }
    if (writing) return;
    if (requested) {
      void saveLatest();
      return;
    }
    timer = setTimeout(
      saveLatest,
      Math.min(saved ? 10000 : 1500, Math.max(0, 30000 - (Date.now() - (queuedAt ?? Date.now()))))
    );
  };
  async function saveLatest() {
    const task = pending;
    if (!task || writing) return;
    pending = undefined;
    queuedAt = undefined;
    requested = false;
    writing = true;
    lastStarted = Date.now();
    try {
      await task.run();
    } catch {
      report("receipt-error", lastStarted);
    } finally {
      writing = false;
      arm();
    }
  }
  return {
    flush(suspending: boolean) {
      // 连续推送不逐轮扫描主库，进入后台时优先提交最后一份已确认水位。
      if (
        !pending ||
        (!suspending && lastStarted !== undefined && Date.now() - lastStarted < 10000)
      )
        return;
      requested = true;
      arm();
    },
    async read(driver: ReplicaDriver, token: string, context: string) {
      const port = receiptPorts.get(driver);
      if (!port) return;
      const started = Date.now();
      const reply = await port(token, context).catch(() => {
        report("receipt-error", started);
        return undefined;
      });
      if (reply?.status === "hit" && typeof reply.material === "string") {
        return reply.material;
      }
    },
    accepted(token: string, settled: boolean) {
      saved = { token, settled };
    },
    schedule(
      driver: ReplicaDriver,
      token: string,
      context: string,
      encode: () => string | undefined,
      settled: boolean
    ) {
      // CAS 重试或捕获使用的写前分支也可能提交最后一笔。只有签发端口可共享，读取限原始租约。
      const port = receiptPorts.get(driver.pages?.lease ?? driver);
      const next = { token, settled };
      if (!port || covers(saved, next)) return;
      if (pending?.token === token && pending.settled && !settled) return;
      const refresh = pending?.token !== token;
      queuedAt ??= Date.now();
      pending = {
        token,
        settled,
        async run() {
          const started = Date.now();
          const material = encode();
          if (!material) return report("receipt-skipped", started);
          if ((await port(token, context, material)).status === "saved") {
            saved = next;
            report("receipt-saved", started);
          } else report("receipt-stale", started);
        },
      };
      if (refresh) arm();
    },
  };
}

export type OpenReplicaOverlay = (
  purpose: "capture" | "receive"
) => Promise<Parameters<WasmReplicaRuntime["openPages"]>[1]>;

async function openPageLease(
  frozen: MobileCaptureScope,
  purpose: "capture" | "receive",
  transport: ReplicaInvoke
) {
  const lease = await trackLibraryRequest(
    transport<{
      status: string;
      id: string;
      url: string;
      pageSize: number;
      pages: number;
      receipt?: boolean;
      stamp: string;
    }>("replica_snapshot_open", { payload: { scope: frozen, purpose } }),
    "replica_snapshot_open"
  );
  if (lease?.status !== "pages" || !/^[a-f0-9-]{36}$/.test(lease.id))
    throw new Error("REPLICA_PAGES_INVALID");
  return lease;
}

export async function openMobileReplicaFileSnapshot(
  scope: MobileCaptureScope,
  purpose: "capture" | "receive",
  runtime: WasmReplicaRuntime,
  check: () => void,
  transport: ReplicaInvoke,
  overlay: OpenReplicaOverlay
): Promise<{ stamp: string; driver: ReplicaDriver }> {
  check();
  const frozen = structuredClone(scope);
  const lease = await openPageLease(frozen, purpose, transport);
  const { id, url, pageSize, pages, stamp } = lease;
  let closed = false;
  let file: Awaited<ReturnType<OpenReplicaOverlay>> | undefined;
  const close = () => {
    if (closed) return;
    closed = true;
    void trackLibraryRequest(
      transport("replica_snapshot_release", { payload: { scope: frozen, id } }),
      "replica_snapshot_release"
    ).catch(error => console.warn("复制页租约释放失败", error));
  };
  try {
    check();
    if (
      typeof stamp !== "string" ||
      !stamp ||
      stamp.length > 1024 ||
      !Number.isInteger(pageSize) ||
      pageSize < 512 ||
      pageSize > 65536 ||
      pageSize & (pageSize - 1) ||
      !Number.isInteger(pages) ||
      pages < 1 ||
      pages > 0xfffffffe ||
      typeof url !== "string" ||
      !url
    )
      throw new Error("REPLICA_PAGES_INVALID");
    const length = Math.min(256 * 1024, pages * pageSize);
    const part = await trackLibraryRequest(
      transport<{ offset: number; bytes: string }>("replica_snapshot_read", {
        payload: { scope: frozen, id, offset: 0, length },
      }),
      "replica_snapshot_read"
    );
    check();
    if (
      part?.offset !== 0 ||
      typeof part.bytes !== "string" ||
      part.bytes.length !== Math.ceil(length / 3) * 4
    )
      throw new Error("REPLICA_PAGES_INVALID");
    const initial = Buffer.from(part.bytes, "base64");
    if (initial.length !== length) throw new Error("REPLICA_PAGES_INVALID");
    file = await overlay(purpose);
    check();
    let stale = false;
    const read = (first: number, count: number) => {
      if (stale || closed) throw new Error("REPLICA_PAGES_STALE");
      if (count && (first + count - 1) * pageSize <= length)
        return new Uint8Array(
          initial.subarray((first - 1) * pageSize, (first + count - 1) * pageSize)
        );
      const xhr = new XMLHttpRequest();
      xhr.open("GET", url, false);
      xhr.responseType = "arraybuffer";
      xhr.timeout = 15000;
      xhr.setRequestHeader("x-tau-pages", JSON.stringify([id, first, count]));
      try {
        xhr.send();
      } catch (cause) {
        throw new Error("REPLICA_PAGES_IO", { cause });
      }
      if (xhr.status === 409) stale = true;
      if (xhr.status === 400) throw new Error("REPLICA_PAGES_INVALID");
      if (xhr.status === 500 && xhr.response instanceof ArrayBuffer) {
        const reason = new TextDecoder().decode(xhr.response);
        if (/^REPLICA_PAGES_IO:[0-9]{1,10}$/.test(reason)) throw new Error(reason);
      }
      if (xhr.status === 200 && !count && !xhr.response) return new Uint8Array();
      if (
        xhr.status !== 200 ||
        !(xhr.response instanceof ArrayBuffer) ||
        xhr.response.byteLength !== pageSize * count
      )
        throw new Error(stale ? "REPLICA_PAGES_STALE" : "REPLICA_PAGES_IO");
      return new Uint8Array(xhr.response);
    };
    const driver = runtime.openPages(
      {
        pageSize,
        pages,
        read,
        close,
        valid() {
          if (stale || closed) return false;
          try {
            read(1, 0);
            return true;
          } catch (error) {
            if (stale) return false;
            throw error;
          }
        },
      },
      file
    );
    if (lease.receipt) {
      const port: ReceiptPort = async (expected, context, save) => {
        check();
        const run = (id: string) => {
          const command = "replica_snapshot_receipt";
          return trackLibraryRequest(
            transport<Awaited<ReturnType<ReceiptPort>>>(command, {
              payload: { scope: frozen, id, expected, context, save },
            }),
            command
          );
        };
        if (save === undefined || (purpose === "receive" && !closed)) {
          if (closed) throw new Error("REPLICA_PAGES_STALE");
          return run(id);
        }
        // 捕获租约只证明写前状态。签发时重新核实队列已空、主库身份与提交水位。
        const current = await openPageLease(frozen, "receive", transport);
        try {
          check();
          if (!current.receipt || current.stamp !== expected) return { status: "stale" };
          return await run(current.id);
        } finally {
          const command = "replica_snapshot_release";
          await trackLibraryRequest(
            transport(command, { payload: { scope: frozen, id: current.id } }),
            command
          );
        }
      };
      receiptPorts.set(driver, port);
      if (driver.pages?.lease) receiptPorts.set(driver.pages.lease, port);
    }
    return { stamp, driver };
  } catch (error) {
    if (!closed) {
      try {
        file?.close();
      } finally {
        close();
      }
    }
    throw error;
  }
}

/** 原生只交付所属作用域的不可变字节；WASM副本通过原CAS水位提交。 */
export async function observeMobileReplicaFileSnapshot(
  scope: MobileCaptureScope,
  purpose: "bootstrap" | "upgrade" | "retention",
  runtime: WasmReplicaRuntime,
  check: () => void,
  transport: ReplicaInvoke,
  onCopy?: (received: number, total: number) => void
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
    onCopy?.(0, result.bytes);
    const chunks = async function* () {
      for (let offset = 0; offset < result.bytes;) {
        const length = Math.min(
          runtime.storage?.importSnapshot ? 100 : 512 * 1024,
          result.bytes - offset
        );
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
        if (offset < result.bytes) onCopy?.(offset, result.bytes);
      }
    };
    driver = await runtime.openFile(chunks(), result);
    check();
    onCopy?.(result.bytes, result.bytes);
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

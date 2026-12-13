import { createHash } from "@tau/database-replication/crypto";
import { Buffer } from "@tau/database-replication/bytes";
import type { ReplicaDiagnostics } from "@tau/database-replication/diagnostics";
import { changesetGroup, type SyncFile } from "../replica-changeset-transfer";
import { allocate, readWindow, type FileCall, type FileRequest } from "./native-vfs";

export interface StorageLease {
  token: string;
  url: string;
}
const chunk = 512 * 1024;
const text = new TextDecoder();
export function nativeFileCall(lease: StorageLease, diagnostics: ReplicaDiagnostics): FileCall {
  if (typeof document !== "undefined" || !/^[a-f0-9-]{36}$/.test(lease.token))
    throw new Error("REPLICA_STORAGE_INVALID");
  const headers = /^https?:\/\/tauplan\.localhost\//.test(lease.url);
  let count = 0,
    bytes = 0,
    handles = 0,
    peak = 0,
    last = performance.now(),
    peakBytes = 0;
  const sizes = new Map<string, number>();
  const totals = {
    filesCreated: 0,
    filesClosed: 0,
    fileReads: 0,
    fileWrites: 0,
    fileSeals: 0,
    fileFlushes: 0,
  };
  const send: FileCall = (request: FileRequest, data?: Uint8Array) => {
    const start = performance.now();
    const xhr = new XMLHttpRequest();
    xhr.open("POST", lease.url, false);
    xhr.timeout = ["import", "baseline", "joinDelta"].includes(request.op) ? 180000 : 30000;
    xhr.responseType = "arraybuffer";
    xhr.setRequestHeader("x-tau-plan", JSON.stringify([lease.token, request]));
    if (headers && data) xhr.setRequestHeader("x-tau-data", Buffer.from(data).toString("base64"));
    try {
      xhr.send(headers || !data ? null : new Uint8Array(data));
    } catch (error) {
      throw new Error(
        error instanceof DOMException && error.name === "TimeoutError"
          ? "REPLICA_STORAGE_TIMEOUT"
          : "REPLICA_STORAGE_UNAVAILABLE"
      );
    }
    const result = new Uint8Array(xhr.response);
    if (xhr.status !== 200) {
      const code = text.decode(result.subarray(0, 64));
      throw new Error(
        /^REPLICA_STORAGE_(FULL|IO|INVALID|CLOSED|BUSY|DAMAGED)$/.test(code)
          ? code
          : "REPLICA_STORAGE_IO"
      );
    }
    count++;
    bytes += result.length + (data?.length ?? 0);
    switch (request.op) {
      case "create":
        totals.filesCreated++;
        peak = Math.max(peak, ++handles);
        break;
      case "page":
        if (result.length) peak = Math.max(peak, ++handles);
        break;
      case "dispose":
        totals.filesClosed++;
        handles--;
        sizes.delete(request.id);
        break;
      case "flush":
        totals.fileFlushes++;
        break;
      case "read":
        totals.fileReads++;
        break;
      case "write":
        totals.fileWrites++;
        sizes.set(
          request.id,
          Math.max(sizes.get(request.id) ?? 0, request.offset + (data?.length ?? 0))
        );
        break;
      case "import":
      case "truncate":
        sizes.set(request.id, request.size);
        break;
      case "baseline":
        sizes.set(request.id, sizes.get(request.plan) ?? 0);
        break;
      case "joinDelta":
        sizes.set(request.id, Number(text.decode(result).split("/")[0]));
        totals.fileSeals++;
        break;
      case "seal":
        totals.fileSeals++;
        break;
    }
    if (["write", "import", "truncate", "baseline", "joinDelta"].includes(request.op)) {
      let total = 0;
      for (const size of sizes.values()) total += size;
      peakBytes = Math.max(peakBytes, total);
    }
    const now = performance.now();
    if (request.op === "joinDelta")
      diagnostics.emit("plan", "prepared", {
        reason: "storage-join-delta",
        bytes: sizes.get(request.id),
        durationMs: now - start,
      });
    if (request.op === "import" || (request.op === "seal" && now - last >= 5000))
      diagnostics.emit("plan", "prepared", {
        reason: request.op === "import" ? "storage-snapshot" : "storage-seal",
        bytes: request.size,
        durationMs: now - start,
      });
    if (now - last >= 5000 || request.op === "import" || request.op === "joinDelta") {
      diagnostics.emit("plan", "summary", {
        reason: "native-io",
        count,
        bytes,
        peakHandles: peak,
        peakBytes,
        ...totals,
        durationMs: now - last,
      });
      last = now;
    }
    return result;
  };
  return (request, data) => {
    try {
      if (request.op === "dispose") {
        // 清理失败仍由父线程按租约回收，不能覆盖原始提交错误。
        try {
          return send(request);
        } catch (error) {
          diagnostics.changed(
            "plan",
            "stop",
            { reason: "storage-cleanup", outcome: "error" },
            error
          );
          return new Uint8Array();
        }
      }
      if (request.op === "write" && data && headers && data.length > 48 * 1024) {
        for (let at = 0; at < data.length; at += 48 * 1024)
          send({ ...request, offset: request.offset + at }, data.subarray(at, at + 48 * 1024));
        return new Uint8Array();
      }
      return send(request, data);
    } catch (error) {
      diagnostics.changed(
        "plan",
        "state",
        { reason: "storage-io", storageStage: "native", outcome: "error" },
        error
      );
      throw error;
    }
  };
}
function nativeChanges(call: FileCall): SyncFile {
  const id = allocate(call, "changes"),
    buffer = new Uint8Array(chunk);
  let offset = 0,
    filled = 0;
  const flush = () => {
    if (!filled) return;
    call({ op: "write", id, offset }, buffer.subarray(0, filled));
    offset += filled;
    filled = 0;
  };
  return {
    write(bytes, { at }) {
      if (at !== offset + filled) throw new Error("REPLICA_STORAGE_INVALID");
      if (bytes.length + filled > chunk) flush();
      buffer.set(bytes, filled);
      filled += bytes.length;
      return bytes.length;
    },
    flush,
    seal: (size, hash) => {
      call({ op: "seal", id, size, hash });
    },
    getSize: () => offset + filled,
    read: readWindow(call, id, () => offset, buffer),
    close: () => {
      call({ op: "dispose", id });
    },
  };
}
export async function nativeSpools(call: FileCall) {
  return changesetGroup(
    async () => nativeChanges(call),
    async () => undefined
  );
}
export async function nativePages(call: FileCall, rollup: boolean) {
  return {
    async read(hash: string, limit: number) {
      const descriptor = text.decode(call({ op: "page", hash, limit, rollup }));
      if (!descriptor) return;
      const [id, length] = descriptor.split("/");
      const size = Number(length);
      if (!id || !Number.isSafeInteger(size) || size < 1 || size > limit)
        throw new Error("REPLICA_STORAGE_INVALID");
      try {
        const bytes = new Uint8Array(size);
        for (let offset = 0; offset < size; offset += chunk) {
          const length = Math.min(chunk, size - offset);
          const part = call({ op: "read", id, offset, length });
          if (part.length !== length) throw new Error("REPLICA_STORAGE_DAMAGED");
          bytes.set(part, offset);
        }
        return bytes;
      } finally {
        call({ op: "dispose", id });
      }
    },
    async write(hash: string, bytes: Uint8Array) {
      const id = allocate(call, "page");
      try {
        for (let offset = 0; offset < bytes.length; offset += chunk)
          call({ op: "write", id, offset }, bytes.subarray(offset, offset + chunk));
        // 滚动整理按槽恢复，槽位名和内容摘要相互独立。
        call({
          op: "seal",
          id,
          size: bytes.length,
          hash: rollup ? createHash("sha256").update(bytes).digest("hex") : hash,
          slot: rollup ? hash : undefined,
        });
      } finally {
        call({ op: "dispose", id });
      }
    },
    async clear() {
      call({ op: "clear", rollup });
    },
  };
}

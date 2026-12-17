import { ReplicaDiagnostics, replicaDiagnosticId } from "@tau/database-replication/diagnostics";
import { Buffer } from "@tau/database-replication/bytes";
import { bytesHash } from "@tau/database-replication/transport";
import {
  newSessionLogRecords,
  prepareSessionRecords,
  projectSessionLog,
} from "@tau/database-replication/main/session-log";
import {
  canonicalJson,
  resourceReferenceId,
  readResourceManifest,
} from "@tau/db-schema/replication";
import {
  readSessionLog,
  sessionInlineBytes,
  type SessionLogRecord,
} from "@tau/collaboration/replication";
import { invoke } from "@tauri-apps/api/core";
import { archiveMobileReplicaResource } from "./replica-resources";
import type { MobileCaptureScope, ReplicaInvoke } from "./replica-capture";
import { trackLibraryRequest } from "./ipc-requests";

interface Access {
  onMissingSession?(): void;
  diagnostics?: ReplicaDiagnostics;
  resolve?(reference: string): Promise<string | undefined>;
  request<T>(request: object): Promise<T>;
  resource(reference: string): Promise<string>;
  check(): void;
}

interface SessionTarget {
  size: number | null;
  revision: string;
  recordsRevision?: string;
  recordsProof?: string;
  resourcesReady?: boolean;
}
interface SessionPage {
  ids: string[];
  targets?: Record<string, SessionTarget>;
}

export type SessionObservations = Partial<Record<"capture" | "apply", string>>;

export function mobilePdfSessionSync(
  scope: MobileCaptureScope,
  checkSession: () => void,
  transport: ReplicaInvoke = invoke,
  diagnostics?: ReplicaDiagnostics,
  resolve?: Access["resolve"],
  observations: SessionObservations = {},
  shouldYield?: () => boolean
) {
  const interrupted = Symbol("session preparation yielded");
  const captured = new Map<string, string>();
  const received = new Map<string, string>();
  const frozen = structuredClone(scope);
  const payload = (request: object) => ({
    scope: { database: frozen.database, generation: frozen.configuration.generation },
    source: frozen.configuration.sourceId,
    capture: frozen.configuration,
    request,
  });
  const check = () => {
    checkSession();
    if (shouldYield?.()) throw interrupted;
  };
  const call = async <T>(request: object): Promise<T> => {
    check();
    const result = await trackLibraryRequest(
      transport<T>("replica_pdf_sessions", { payload: payload(request) }),
      "replica_pdf_sessions"
    );
    check();
    return result;
  };
  const coalesce = <Args extends unknown[]>(
    phase: "capture" | "apply",
    operation: (...args: Args) => Promise<{ count: number; retry: boolean }>
  ) => {
    return async (...args: Args) => {
      const previous = observations[phase];
      delete observations[phase];
      const started = Date.now();
      const detail = { tables: ["chat_session_records"], chat: 1 };
      if (previous === undefined) diagnostics?.changed(phase, "start", detail);
      const observe = async () => {
        const value = await call<unknown>({ action: "observe" });
        if (value !== null && (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)))
          throw new Error("会话输入见证无效，原材料保留");
        return value as string | null;
      };
      try {
        const before = await observe();
        if (before !== null && previous === before) {
          observations[phase] = before;
          return 0;
        }
        if (previous !== undefined)
          diagnostics?.changed(phase, "start", {
            ...detail,
            scopeHash: before === null ? undefined : replicaDiagnosticId(before),
          });
        const result = await operation(...args);
        if (!result.retry && before !== null && (await observe()) === before)
          observations[phase] = before;
        diagnostics?.emit(phase, "prepared", {
          ...detail,
          count: result.count,
          waiting: Number(result.retry),
          durationMs: Date.now() - started,
        });
        return result.count;
      } catch (error) {
        if (error === interrupted) return 0;
        diagnostics?.emit(
          phase,
          "rollback",
          { ...detail, durationMs: Date.now() - started },
          error
        );
        throw error;
      }
    };
  };
  const access: Access = {
    diagnostics,
    resolve,
    check,
    request: call,
    resource: reference =>
      archiveMobileReplicaResource(
        {
          database: frozen.database,
          generation: frozen.configuration.generation,
          sourceId: frozen.configuration.sourceId,
        },
        reference,
        check,
        transport
      ),
  };
  return {
    capture: coalesce("capture", async () => ({
      count: await prepareMobilePdfSessions(access, captured),
      retry: false,
    })),
    receive: coalesce("apply", (failed: readonly { id: string }[] = []) =>
      receiveMobilePdfSessions(
        {
          ...access,
          // 本轮已拒绝的坏片不能在投影时立即重试。
          resolve:
            resolve &&
            (reference =>
              failed.some(item => item.id === resourceReferenceId(reference))
                ? Promise.resolve(undefined)
                : resolve(reference)),
          install: async (id, revision, bytes, recordsRevision, unchanged) => {
            check();
            if (unchanged && recordsRevision !== undefined)
              return call({
                action: "confirm",
                id,
                revision,
                ...(recordsRevision === undefined ? {} : { recordsRevision }),
              });
            const stage = await trackLibraryRequest(
              transport<{ leaseId: string; uploadId: string }>("replica_pdf_sessions", {
                payload: payload({ action: "stageOpen" }),
              }),
              "replica_pdf_sessions"
            );
            try {
              check();
              for (let offset = 0; offset < bytes.length; offset += 64 * 1024)
                await call({
                  action: "stageWrite",
                  ...stage,
                  offset,
                  data: Buffer.from(bytes.subarray(offset, offset + 64 * 1024)).toString("base64"),
                });
              return await access.request({
                action: "install",
                id,
                revision,
                ...(recordsRevision === undefined ? {} : { recordsRevision }),
                ...stage,
              });
            } finally {
              await trackLibraryRequest(
                transport("replica_pdf_sessions", {
                  payload: payload({ action: "stageClose", ...stage }),
                }),
                "replica_pdf_sessions"
              );
            }
          },
        },
        received
      )
    ),
  };
}

async function readSessionResource(access: Access, reference: string): Promise<string | undefined> {
  access.check();
  const id = resourceReferenceId(reference);
  const raw = await access.request<unknown>({ action: "resource", reference });
  if (raw === null) return undefined;
  const manifest = readResourceManifest(raw, bytesHash);
  if (manifest.rootHash !== id) throw new Error("PDF 对话原件清单身份不一致");
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let line = "";
  for (const [part, expected] of manifest.chunks.entries()) {
    const request = { action: "resource", reference, part };
    let data = await access.request<unknown>(request);
    if (data === null && (await access.resolve?.(reference)))
      data = await access.request<unknown>(request);
    if (data === null) return undefined;
    if (typeof data !== "string" || data.length > Math.ceil(expected.size / 3) * 4)
      throw new Error("PDF 对话原件分片超过预算");
    const bytes = Buffer.from(data, "base64");
    if (bytes.length !== expected.size || bytesHash(bytes) !== expected.sha256)
      throw new Error("PDF 对话原件分片校验失败");
    line += decoder.decode(bytes, { stream: true });
  }
  access.check();
  return line + decoder.decode();
}

async function sessionRecords(
  access: Access,
  id: string,
  revision: string,
  recordsRevision?: string,
  recordsProof?: string
) {
  const before: Record<string, SessionLogRecord> = Object.create(null);
  let after: string | null = null;
  while (true) {
    const {
      records,
      recordsProof: nextProof,
    }: { records: { id: string; material: string }[]; recordsProof?: string | null } =
      await access.request({
        action: "records",
        id,
        revision,
        ...(recordsRevision === undefined ? {} : { recordsRevision, recordsProof }),
        after,
      });
    recordsProof = nextProof ?? undefined;
    if (!records.length) return readSessionLog(before);
    for (const record of records) before[record.id] = JSON.parse(record.material);
    after = records[records.length - 1].id;
  }
}

async function sessionBytes(access: Access, id: string, revision: string, size: number) {
  if (!Number.isSafeInteger(size) || size < 0) throw new Error("PDF 对话原字节长度无效");
  let result: Uint8Array | undefined;
  let offset = 0;
  do {
    const chunk = await access.request<{ data: string; nextOffset: number; eof: boolean }>({
      action: "read",
      id,
      revision,
      offset,
    });
    const bytes = Buffer.from(chunk.data, "base64");
    if (
      chunk.nextOffset !== offset + bytes.length ||
      chunk.nextOffset > size ||
      chunk.eof !== (chunk.nextOffset === size) ||
      (!chunk.eof && !bytes.length)
    )
      throw new Error("PDF 对话原字节读取不完整，原文件保留");
    if (!result && chunk.eof) return bytes;
    result ??= new Uint8Array(size);
    result.set(bytes, offset);
    offset = chunk.nextOffset;
  } while (offset < size);
  return result;
}

async function receiveMobilePdfSessions(
  access: Access & {
    install(
      id: string,
      revision: string,
      bytes: Uint8Array,
      recordsRevision: string | undefined,
      unchanged: boolean
    ): Promise<{ applied: boolean; revision?: string; changed?: boolean }>;
  },
  cache = new Map<string, string>()
): Promise<{ count: number; retry: boolean }> {
  let after: string | null = null,
    installed = 0,
    retry = false;
  const seen = new Set<string>();
  while (true) {
    const { ids, targets }: SessionPage = await access.request({ action: "page", after });
    if (!ids.length) break;
    for (const id of ids) {
      seen.add(id);
      const { size, revision, recordsRevision, recordsProof, resourcesReady } =
        targets?.[id] ??
        (await access.request<SessionTarget>({
          action: "target",
          id,
        }));
      if (resourcesReady === false && !access.resolve) {
        after = id;
        continue;
      }
      const witnessed =
        recordsRevision === undefined ? undefined : canonicalJson({ revision, recordsRevision });
      if (witnessed !== undefined && cache.get(id) === witnessed) {
        after = id;
        continue;
      }
      const log = await sessionRecords(access, id, revision, recordsRevision, recordsProof);
      if (size === null && !Object.keys(log).length) {
        // 没有可投影的历史，等目录、文件或记录变化后再检查。
        if (witnessed !== undefined) cache.set(id, witnessed);
        after = id;
        continue;
      }
      const stamp = (value: string) =>
        recordsRevision === undefined
          ? bytesHash(
              new TextEncoder().encode(
                canonicalJson({ revision: value, ids: Object.keys(log).sort() })
              )
            )
          : canonicalJson({ revision: value, recordsRevision });
      if (cache.get(id) !== stamp(revision)) {
        const before = size === null ? undefined : await sessionBytes(access, id, revision, size);
        const bytes = await projectSessionLog(id, log, before, "", {
          onBranches: branches =>
            access.diagnostics?.emit("plan", "prepared", {
              branches,
              chat: 1,
              scopeHash: replicaDiagnosticId(id),
              tables: ["chat_session_records"],
            }),
          check: access.check,
          read: reference => readSessionResource(access, reference),
        });
        if (bytes) {
          const unchanged =
            before !== undefined &&
            before.length === bytes.length &&
            bytes.every((value, index) => before[index] === value);
          const result = await access.install(id, revision, bytes, recordsRevision, unchanged);
          if (result.applied) {
            if (typeof result.revision !== "string" || typeof result.changed !== "boolean")
              throw new Error("PDF 对话接收缺少文件见证");
            cache.set(id, stamp(result.revision));
            if (result.changed) installed++;
          } else retry = true;
        } else retry = true;
      }
      after = id;
    }
  }
  for (const id of cache.keys()) if (!seen.has(id)) cache.delete(id);
  return { count: installed, retry };
}

export async function prepareMobilePdfSessions(
  access: Access,
  cache?: Map<string, string>
): Promise<number> {
  let after: string | null = null;
  let prepared = 0;
  const seen = new Set<string>();
  while (true) {
    const page: SessionPage = await access.request({
      action: "page",
      after,
      history: Boolean(cache),
    });
    if (!page.ids.length) {
      for (const id of cache?.keys() ?? []) if (!seen.has(id)) cache?.delete(id);
      return prepared;
    }
    for (const id of page.ids) {
      seen.add(id);
      access.check();
      const observed = page.targets?.[id];
      // 只放行分页时已确认缺失的文件，读取期间消失仍由原件校验拦截。
      if (observed?.size === null) {
        access.onMissingSession?.();
        cache?.delete(id);
        after = id;
        continue;
      }
      if (observed && cache?.get(id) === observed.revision) {
        after = id;
        continue;
      }
      const current = await access.request<{ revision: string; size: number } | null>({
        action: "begin",
        id,
      });
      if (!current && observed) cache?.set(id, observed.revision);
      if (!current || cache?.get(id) === current.revision) {
        after = id;
        continue;
      }
      const { revision, size } = current;
      const request = <T>(data: object) => access.request<T>({ id, revision, ...data });
      const before = await sessionRecords(access, id, revision);
      const bytes = await sessionBytes(access, id, revision, size);
      const ranges = new Map<string, { offset: number; length: number }>();
      let start = 0;
      const locate = (raw: Uint8Array) => {
        const digest = bytesHash(raw);
        const known = ranges.get(digest);
        if (known) return known;
        while (start < bytes.length) {
          const offset = start;
          const newline = bytes.indexOf(10, offset);
          const end = newline < 0 ? bytes.length : newline;
          start = end + 1;
          const length = end - offset;
          if (length <= sessionInlineBytes) continue;
          const hash = bytesHash(bytes.subarray(offset, end));
          const range = { offset, length };
          ranges.set(hash, range);
          if (hash === digest) return range;
        }
        return undefined;
      };
      const archive = async (range: { offset: number; length: number }) => {
        const reference = await request<string>({ action: "archive", ...range });
        resourceReferenceId(reference);
        return reference;
      };
      const log = await prepareSessionRecords(id, bytes, before, {
        check: access.check,
        bytes: raw => {
          const range = locate(raw);
          if (!range || range.length !== raw.length)
            throw new Error("PDF 对话原行见证缺失，原文件保留");
          return archive(range);
        },
        resource: access.resource,
        read: async reference => {
          const line = await readSessionResource(access, reference);
          if (!line) throw new Error("PDF 对话原件尚未恢复，原文件保留");
          return line;
        },
      });
      const records = newSessionLogRecords(log, new Set(Object.keys(before)));
      for (let index = 0; index < records.length;) {
        let end = index,
          bytes = 2;
        while (end < records.length && end - index < 64) {
          const size = Buffer.byteLength(JSON.stringify(records[end])) + 1;
          if (bytes + size > 1024 * 1024) break;
          bytes += size;
          end++;
        }
        if (end === index) throw new Error("会话记录超过提交预算，原文件保留");
        const result = await request<{ prepared: number }>({
          action: "commit",
          records: records.slice(index, end),
        });
        prepared += result.prepared;
        index = end;
      }
      cache?.set(id, revision);
      after = id;
    }
  }
}

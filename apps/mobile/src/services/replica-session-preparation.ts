import { ReplicaDiagnostics, replicaDiagnosticId } from "@tau/database-replication/diagnostics";
import { Buffer } from "@tau/database-replication/bytes";
import { bytesHash } from "@tau/database-replication/transport";
import {
  newSessionLogRecords,
  prepareSessionLog,
  projectSessionLog,
} from "@tau/database-replication/main/session-log";
import {
  canonicalJson,
  readObject,
  resourceReferenceId,
  readResourceManifest,
} from "@tau/db-schema/replication";
import { readSessionLog, type SessionLogRecord } from "@tau/collaboration/replication";
import { invoke } from "@tauri-apps/api/core";
import { archiveMobileReplicaResource } from "./replica-resources";
import type { MobileCaptureScope, ReplicaInvoke } from "./replica-capture";
import { trackLibraryRequest } from "./ipc-requests";

interface Access {
  diagnostics?: ReplicaDiagnostics;
  request<T>(request: object): Promise<T>;
  resource(reference: string): Promise<string>;
  check(): void;
}

interface SessionTarget {
  size: number | null;
  revision: string;
  recordsRevision?: string;
  resourcesReady?: boolean;
}
interface SessionPage {
  ids: string[];
  targets?: Record<string, SessionTarget>;
}

export function mobilePdfSessionSync(
  scope: MobileCaptureScope,
  check: () => void,
  transport: ReplicaInvoke = invoke,
  diagnostics?: ReplicaDiagnostics
) {
  const captured = new Map<string, string>();
  const received = new Map<string, string>();
  const frozen = structuredClone(scope);
  const payload = (request: object) => ({
    scope: { database: frozen.database, generation: frozen.configuration.generation },
    source: frozen.configuration.sourceId,
    capture: frozen.configuration,
    request,
  });
  const call = async <T>(request: object): Promise<T> => {
    check();
    const result = await trackLibraryRequest(
      transport<T>("replica_pdf_sessions", { payload: payload(request) }),
      "replica_pdf_sessions"
    );
    check();
    return result;
  };
  const coalesce = (
    phase: "capture" | "apply",
    operation: () => Promise<{ count: number; retry: boolean }>
  ) => {
    let completed: string | undefined;
    return async () => {
      const previous = completed;
      completed = undefined;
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
          completed = before;
          return 0;
        }
        if (previous !== undefined)
          diagnostics?.changed(phase, "start", {
            ...detail,
            scopeHash: before === null ? undefined : replicaDiagnosticId(before),
          });
        const result = await operation();
        if (!result.retry && before !== null && (await observe()) === before) completed = before;
        diagnostics?.emit(phase, "prepared", {
          ...detail,
          count: result.count,
          waiting: Number(result.retry),
          durationMs: Date.now() - started,
        });
        return result.count;
      } catch (error) {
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
    receive: coalesce("apply", () =>
      receiveMobilePdfSessions(
        {
          ...access,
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

async function readSessionResource(
  access: Access,
  reference: string,
  supplied?: { value: unknown }
): Promise<Uint8Array | undefined> {
  access.check();
  const id = resourceReferenceId(reference);
  const raw = supplied
    ? supplied.value
    : await access.request<unknown>({ action: "resource", reference, inline: true });
  if (raw === null) return undefined;
  if (!raw || typeof raw !== "object" || !("manifest" in raw))
    throw new Error("PDF 对话原件回复缺少清单");
  const manifest = readResourceManifest(raw.manifest, bytesHash);
  if (manifest.rootHash !== id) throw new Error("PDF 对话原件清单身份不一致");
  const chunks: Uint8Array[] = [];
  for (const [part, expected] of manifest.chunks.entries()) {
    const inlined = part === 0 && "data" in raw;
    if (inlined && (manifest.chunks.length !== 1 || manifest.size > 64 * 1024))
      throw new Error("PDF 对话内联原件超过预算");
    const data = inlined
      ? raw.data
      : await access.request<unknown>({ action: "resource", reference, part });
    if (data === null) return undefined;
    if (typeof data !== "string" || data.length > Math.ceil(expected.size / 3) * 4)
      throw new Error("PDF 对话原件分片超过预算");
    const bytes = Buffer.from(data, "base64");
    if (bytes.length !== expected.size || bytesHash(bytes) !== expected.sha256)
      throw new Error("PDF 对话原件分片校验失败");
    chunks.push(bytes);
  }
  access.check();
  return Buffer.concat(chunks);
}

function sessionResourceReader(access: Access, id: string, log: Record<string, SessionLogRecord>) {
  const records = Object.values(log);
  if (records.some(record => record.session !== id))
    throw new Error("会话材料拥有者不一致，原资料保留");
  const references = [
    ...new Set(records.filter(record => record.kind !== "original").map(record => record.blob)),
  ];
  const consumed = new Set<string>();
  const ready = new Map<string, unknown>();
  let nextReference = 0;
  let allocating = Promise.resolve();
  return async (reference: string) => {
    // 批次共用游标和缓存；串行分配材料，原件字节仍可并行读取。
    const allocation = allocating.then(async () => {
      access.check();
      if (!ready.has(reference) && ready.size) {
        consumed.add(reference);
        return undefined;
      }
      if (!ready.has(reference)) {
        const requested = [reference];
        while (requested.length < 16 && nextReference < references.length) {
          const value = references[nextReference++];
          if (value !== reference && !consumed.has(value)) requested.push(value);
        }
        const reply = await access.request<unknown>({ action: "resources", references: requested });
        if (
          !Array.isArray(reply) ||
          reply.length > requested.length ||
          new TextEncoder().encode(JSON.stringify(reply)).length > 64 * 1024
        )
          throw new Error("会话材料批次回复超过预算，原件保留");
        const expected = new Set(requested);
        const values: unknown[] = reply;
        for (const value of values) {
          const item = readObject(value);
          if (
            typeof item.reference !== "string" ||
            !expected.has(item.reference) ||
            ready.has(item.reference) ||
            !("material" in item)
          )
            throw new Error("会话材料批次回复归属无效，原件保留");
          ready.set(item.reference, item.material);
        }
      }
      consumed.add(reference);
      const supplied = ready.has(reference) ? { value: ready.get(reference) } : undefined;
      ready.delete(reference);
      return supplied;
    });
    allocating = allocation.then(
      () => undefined,
      () => undefined
    );
    return readSessionResource(access, reference, await allocation);
  };
}

async function sessionRecords(
  access: Access,
  id: string,
  revision: string,
  recordsRevision?: string
) {
  const before: Record<string, SessionLogRecord> = Object.create(null);
  let after: string | null = null;
  while (true) {
    const { records }: { records: { id: string; material: string }[] } = await access.request({
      action: "records",
      id,
      revision,
      ...(recordsRevision === undefined ? {} : { recordsRevision }),
      after,
    });
    if (!records.length) return readSessionLog(before);
    for (const record of records) before[record.id] = JSON.parse(record.material);
    after = records[records.length - 1].id;
  }
}

async function sessionBytes(access: Access, id: string, revision: string, size: number) {
  if (!Number.isSafeInteger(size) || size < 0) throw new Error("PDF 对话原字节长度无效");
  const chunks: Uint8Array[] = [];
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
    chunks.push(bytes);
    offset = chunk.nextOffset;
  } while (offset < size);
  return Buffer.concat(chunks);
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
      const { size, revision, recordsRevision, resourcesReady } =
        targets?.[id] ??
        (await access.request<SessionTarget>({
          action: "target",
          id,
        }));
      if (resourcesReady === false) {
        after = id;
        continue;
      }
      const witnessed =
        recordsRevision === undefined ? undefined : canonicalJson({ revision, recordsRevision });
      if (witnessed !== undefined && cache.get(id) === witnessed) {
        after = id;
        continue;
      }
      const log = await sessionRecords(access, id, revision, recordsRevision);
      const read = sessionResourceReader(access, id, log);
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
          read,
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
      const read = sessionResourceReader(access, id, before);
      const bytes = await sessionBytes(access, id, revision, size);
      const ranges = new Map<string, { offset: number; length: number }>();
      let start = 0;
      for (let index = 0; index <= bytes.length; index++) {
        if (index === bytes.length || bytes[index] === 10) {
          const line = bytes.subarray(start, index);
          ranges.set(bytesHash(line), { offset: start, length: line.length });
          start = index + 1;
        }
      }
      const archive = async (range: { offset: number; length: number }) => {
        const reference = await request<string>({ action: "archive", ...range });
        resourceReferenceId(reference);
        return reference;
      };
      const log = readSessionLog(
        JSON.parse(
          await prepareSessionLog(id, bytes, canonicalJson(before), {
            check: access.check,
            original: () => archive({ offset: 0, length: size }),
            bytes: raw => {
              const range = ranges.get(bytesHash(raw));
              if (!range || range.length !== raw.length)
                throw new Error("PDF 对话原行见证缺失，原文件保留");
              return archive(range);
            },
            resource: access.resource,
            read: async reference => {
              const bytes = await read(reference);
              if (!bytes) throw new Error("PDF 对话原件尚未恢复，原文件保留");
              return bytes;
            },
          })
        )
      );
      const records = newSessionLogRecords(log, new Set(Object.keys(before)));
      for (let index = 0; index < records.length; index += 64) {
        const result = await request<{ prepared: number }>({
          action: "commit",
          records: records.slice(index, index + 64),
        });
        prepared += result.prepared;
      }
      cache?.set(id, revision);
      after = id;
    }
  }
}

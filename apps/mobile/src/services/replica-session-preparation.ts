import { Buffer } from "@tau/database-replication/bytes";
import { bytesHash } from "@tau/database-replication/transport";
import {
  newSessionLogRecords,
  prepareSessionLog,
} from "@tau/database-replication/main/session-log";
import { canonicalJson, resourceReferenceId } from "@tau/db-schema/replication";
import { readSessionLog, type SessionLogRecord } from "@tau/collaboration/replication";
import { invoke } from "@tauri-apps/api/core";
import { archiveMobileReplicaResource } from "./replica-resources";
import type { MobileCaptureScope, ReplicaInvoke } from "./replica-capture";
import { trackLibraryRequest } from "./ipc-requests";

interface Access {
  request<T>(request: object): Promise<T>;
  resource(reference: string): Promise<string>;
  check(): void;
}

export function mobilePdfSessionCapture(
  scope: MobileCaptureScope,
  check: () => void,
  transport: ReplicaInvoke = invoke
) {
  const cache = new Map<string, string>();
  const frozen = structuredClone(scope);
  return () =>
    prepareMobilePdfSessions(
      {
        check,
        request: async <T>(request: object): Promise<T> => {
          check();
          const result = await trackLibraryRequest(
            transport<T>("replica_pdf_sessions", {
              payload: {
                scope: { database: frozen.database, generation: frozen.configuration.generation },
                source: frozen.configuration.sourceId,
                capture: frozen.configuration,
                request,
              },
            }),
            "replica_pdf_sessions"
          );
          check();
          return result;
        },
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
      },
      cache
    );
}

export async function prepareMobilePdfSessions(
  access: Access,
  cache?: Map<string, string>
): Promise<number> {
  let after: string | null = null;
  let prepared = 0;
  const seen = new Set<string>();
  while (true) {
    const page: { ids: string[] } = await access.request({ action: "page", after });
    if (!page.ids.length) {
      for (const id of cache?.keys() ?? []) if (!seen.has(id)) cache?.delete(id);
      return prepared;
    }
    for (const id of page.ids) {
      seen.add(id);
      access.check();
      const current = await access.request<{ revision: string; size: number } | null>({
        action: "begin",
        id,
      });
      if (!current || cache?.get(id) === current.revision) {
        after = id;
        continue;
      }
      const { revision, size } = current;
      const request = <T>(data: object) => access.request<T>({ id, revision, ...data });
      const before: Record<string, SessionLogRecord> = Object.create(null);
      let cursor: string | null = null;
      while (true) {
        const { records }: { records: { id: string; material: string }[] } = await request({
          action: "records",
          after: cursor,
        });
        if (!records.length) break;
        for (const record of records) before[record.id] = JSON.parse(record.material);
        cursor = records[records.length - 1].id;
      }
      readSessionLog(before);
      const chunks: Uint8Array[] = [];
      let offset = 0;
      do {
        const chunk = await request<{ data: string; nextOffset: number; eof: boolean }>({
          action: "read",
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
      const bytes = Buffer.concat(chunks);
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

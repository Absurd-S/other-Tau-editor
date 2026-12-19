import {
  diagnoseReplicaDatabase,
  replicaWork,
  replicaDiagnosticId,
} from "@tau/database-replication/diagnostics";
import type { InlineDocumentPreparation } from "@tau/database-replication/main/inline-documents";
import type Database from "better-sqlite3";
import {
  RESOURCE_REFERENCE_PREFIX,
  resourceReferenceId,
  readSqlValue,
} from "@tau/db-schema/replication";
import { RecoveryRowStore } from "@tau/database-replication/recovery-rows";
import { rememberUnavailableResource } from "@tau/database-replication/main/unavailable-resources";
import { prepareReplicaFileSource, prepareReplicaBytes } from "./resource-source";
import { dirname } from "node:path";
import { readFile } from "node:fs/promises";
import { lstatSync, type BigIntStats } from "node:fs";
import { chatSessionDirOfDb, resolveSessionFile, sessionFilesById } from "../pi-session-paths";
import { sessionRecordResources, type SessionLogRecord } from "@tau/collaboration/replication";
import {
  fileFingerprint,
  sessionFileWitness,
  discardSessionProjection,
  verifySessionFile,
  type StagedSessionProjection,
} from "./session-projection";
import { changedSessionInput, type SessionPrefix, type SessionRecordRow } from "./session-job";
import { runSessionJob } from "./session-worker";
import type { SessionReceipts } from "./session-receipts";
import { mainReplicaMaterial } from "@tau/database-replication/main/registration";
import pendingBookmarks from "@tau/db-schema/src/replication/pdf-bookmarks-pending.sql?raw";
import annotationPage from "@tau/db-schema/src/replication/pdf-annotations-page.sql?raw";
import sourcePage from "@tau/db-schema/src/replication/pdf-sources-page.sql?raw";
import sessionPage from "@tau/db-schema/src/replication/pdf-sessions-page.sql?raw";
import {
  prepareLegacyPdfAnnotation,
  type LegacyPdfAnnotation,
} from "@tau/database-replication/main/pdf-annotations";
import { setImmediate } from "node:timers/promises";
import {
  replicaDatabaseBatch,
  replicaDatabasePhysicalConnection,
  replicaDatabaseProfile,
} from "./managed";

function preparationCheck(db: Database.Database, source: string, scope: () => void) {
  return () => {
    scope();
    if (!db.open) throw new Error("PDF 资源所属资料库已关闭");
    if (mainReplicaMaterial(db)) throw new Error("已有复制会话需显式迁移，原 PDF 和队列保留");
    if (db.prepare("SELECT source_id FROM library_identity WHERE id=1").pluck().get() !== source)
      throw new Error("PDF 资源来源已变化，原资料保留");
  };
}

function sessionRecords(
  db: Database.Database,
  id: string,
  check: () => void,
  observe?: (rows: SessionRecordRow[]) => void
) {
  const page = db.prepare(
    "SELECT id,material FROM chat_session_records WHERE session_id=? AND id>? ORDER BY id LIMIT 32"
  );
  return async (cursor: string) => {
    check();
    if (
      !cursor &&
      db.prepare("SELECT 1 FROM chat_session_records WHERE session_id=? AND id=''").get(id)
    )
      throw new Error("会话日志记录身份无效");
    const rows = page.all(id, cursor) as SessionRecordRow[];
    observe?.(rows);
    return rows;
  };
}

export async function prepareLegacyMediaSessionLogs(
  db: Database.Database,
  input: Parameters<typeof prepareReplicaFileSource>[1] & {
    readonly source: string;
    readonly onMissingSession?: () => void;
    readonly read?: (reference: string) => Promise<Uint8Array>;
  }
): Promise<{ prepared: number }> {
  return prepareMediaSessionLogs(db, {
    ...input,
    check: preparationCheck(db, input.source, input.check),
    // 旧会话的原始行单独保全，无法解析的展示附件只记录缺件身份。
    unresolved: (reference, check) =>
      rememberUnavailableResource(db, reference, check, "legacy-source-unresolved"),
  });
}

export function captureMediaSessionLogs(
  db: Database.Database,
  input: Parameters<typeof prepareLegacyMediaSessionLogs>[1] & {
    readonly shouldYield?: () => boolean;
    readonly deferChanged?: (id: string) => void;
    readonly receipts?: SessionReceipts;
  },
  cache: Map<string, string>,
  sessionIds?: ReadonlySet<string>
): Promise<{ prepared: number }> {
  const check = sessionCaptureCheck(db, input.source, input.check);
  return prepareMediaSessionLogs(db, { ...input, check }, cache, sessionIds);
}

function sessionCaptureCheck(db: Database.Database, source: string, scope: () => void) {
  const profile = replicaDatabaseProfile(db);
  if (!profile?.tables.some(table => table.name === "chat_session_records"))
    throw new Error("PDF 对话原件尚未接入当前捕获范围，原文件保留");
  const check = () => {
    scope();
    if (
      !db.open ||
      replicaDatabaseProfile(db) !== profile ||
      db.prepare("SELECT source_id FROM library_identity WHERE id=1").pluck().get() !== source
    )
      throw new Error("PDF 对话所属捕获会话已变化，原文件保留");
  };
  return check;
}

// 水位覆盖整条连接。另一笔提交、文件替换或连接切换都会撤销追加资格。
const lastPrefix = new WeakMap<
  Map<string, string>,
  {
    id: string;
    db: Database.Database;
    version: string;
    prefix: SessionPrefix;
  }
>();

async function prepareMediaSessionLogs(
  db: Database.Database,
  input: Parameters<typeof captureMediaSessionLogs>[1],
  cache?: Map<string, string>,
  sessionIds?: ReadonlySet<string>
): Promise<{ prepared: number }> {
  if (db.inTransaction) throw new Error("会话文件准备不能持有业务写锁");
  const directory = chatSessionDirOfDb(db);
  if (!directory) throw new Error("会话文件所属库没有持久目录");
  const check = input.check;
  const rows = new RecoveryRowStore(db, input.source, new Set(["chat_session"]));
  const imageDirectoryStamp = () => {
    const info = lstatSync(input.directory, { bigint: true, throwIfNoEntry: false });
    return info ? fileFingerprint(info) : "missing";
  };
  const seen = new Set<string>();
  let historicalFiles: ReadonlyMap<string, readonly string[]> | undefined;
  let after: string | null = null,
    prepared = 0;
  const sessions = db.prepare(sessionPage);
  while (true) {
    await setImmediate();
    check();
    const page = sessions.all({ after, limit: 16, history: cache ? 1 : 0 }) as {
      id: Buffer;
      file: Buffer | null;
      invalid: number;
      orphan: number;
    }[];
    if (!page.length) {
      if (sessionIds && [...sessionIds].some(id => !seen.has(id)))
        throw new Error("待删除会话的原始材料未能全部保全，原文件保留");
      if (!sessionIds) for (const id of cache?.keys() ?? []) if (!seen.has(id)) cache?.delete(id);
      return { prepared };
    }
    for (const row of page) {
      check();
      // 指定会话的删除前保全必须完成。只有后台扫描可以在两份原件之间让出。
      if (!sessionIds && input.shouldYield?.()) return { prepared };
      const decode = (bytes: Uint8Array) =>
        new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      const id = decode(row.id);
      if (sessionIds && !sessionIds.has(id)) {
        after = id;
        continue;
      }
      const historical =
        cache &&
        db.prepare("SELECT 1 FROM chat_session_records WHERE session_id=? LIMIT 1").get(id);
      if (row.invalid || (row.orphan && !historical))
        throw new Error("PDF会话来源或拥有者无效，原资料保留");
      seen.add(id);
      const retained = row.file
        ? []
        : ((historicalFiles ??= sessionFilesById(directory)).get(id) ?? []);
      if (retained.length > 1) throw new Error("同一会话有多份原文件，保留材料并拒绝选择");
      const path = row.file ? resolveSessionFile(directory, decode(row.file)) : retained[0];
      if (!path) {
        after = id;
        continue;
      }
      const ref = { table: "chat_session", key: [id] };
      const rowFingerprint = () => {
        check();
        if (!row.file) {
          if (db.prepare("SELECT 1 FROM chat_session WHERE id=?").get(id))
            throw new Error("历史会话目录已变化，请重试");
          return `deleted:${id}`;
        }
        const current = db
          .prepare(
            "SELECT CAST(session_file AS BLOB) FROM chat_session WHERE id=? AND scope IN ('pdf-chat','audio-note-chat','video-note-chat','main-chat','vibe-learning-chat','content-chat') AND (? OR ((scope='main-chat' AND chat_session.domain_ref IS NULL) OR (scope='content-chat' AND EXISTS(SELECT 1 FROM contents WHERE contents.id=substr(chat_session.domain_ref,9) AND 'content:'||CAST(contents.id AS TEXT)=chat_session.domain_ref)) OR (scope='vibe-learning-chat' AND EXISTS(SELECT 1 FROM vibe_learning_project WHERE vibe_learning_project.id=chat_session.domain_ref AND CAST(vibe_learning_project.id AS TEXT)=chat_session.domain_ref)) OR (scope='pdf-chat' AND EXISTS(SELECT 1 FROM pdfs WHERE pdfs.id=chat_session.domain_ref AND CAST(pdfs.id AS TEXT)=chat_session.domain_ref)) OR (scope='audio-note-chat' AND EXISTS(SELECT 1 FROM audio_note_sources WHERE audio_note_sources.id=chat_session.domain_ref AND CAST(audio_note_sources.id AS TEXT)=chat_session.domain_ref)) OR (scope='video-note-chat' AND EXISTS(SELECT 1 FROM video_notes WHERE video_notes.id=chat_session.domain_ref AND CAST(video_notes.id AS TEXT)=chat_session.domain_ref))))"
          )
          .pluck()
          .get(id, historical ? 1 : 0);
        if (!(current instanceof Uint8Array) || !Buffer.from(current).equals(row.file))
          throw new Error("会话目录已变化，请重试");
        return rows.fingerprint(ref);
      };
      const inspect = replicaDatabasePhysicalConnection(db).transaction(rowFingerprint);
      const fingerprint = inspect();
      let observed: BigIntStats;
      try {
        observed = lstatSync(path, { bigint: true });
      } catch (error) {
        if (
          (error as NodeJS.ErrnoException).code === "ENOENT" &&
          (!sessionIds ||
            db.prepare("SELECT 1 FROM chat_session_records WHERE session_id=? LIMIT 1").get(id))
        ) {
          input.onMissingSession?.();
          cache?.delete(id);
          after = id;
          continue;
        }
        throw error;
      }
      const witness = fileFingerprint(observed);
      const stamp = fingerprint + ":" + witness;
      const cached = cache?.get(id);
      const pending = stamp + ":manifests:";
      if (
        cached === stamp ||
        (cached?.startsWith(pending) &&
          !db
            .prepare(
              "SELECT 1 FROM json_each(?) m CROSS JOIN resource_blobs b ON b.id=m.value LIMIT 1"
            )
            .get(cached.slice(pending.length))) ||
        (cached?.startsWith(stamp + ":images:") &&
          cached === stamp + ":images:" + imageDirectoryStamp())
      ) {
        after = id;
        continue;
      }
      const current = () => {
        check();
        if (
          (db.inTransaction ? rowFingerprint() : inspect()) !== fingerprint ||
          fileFingerprint(lstatSync(path, { bigint: true })) !== witness
        )
          throw new Error(changedSessionInput + " 会话准备期间原行或文件已变化，原资料保留");
      };
      const access = { ...input, check: current };
      let missingImages = false;
      const missingManifests = new Set<string>();
      const physical = replicaDatabasePhysicalConnection(db);
      const revision = physical.prepare("SELECT total_changes()").safeIntegers(true).pluck();
      const version = () =>
        physical.pragma("data_version", { simple: true }) + ":" + revision.get();
      let generation = version();
      const previous = cache && lastPrefix.get(cache);
      const prefix =
        !sessionIds &&
        previous?.id === id &&
        previous.db === db &&
        previous.version === generation &&
        cached?.endsWith(":" + previous.prefix.witness)
          ? previous.prefix
          : undefined;
      let appending = !!prefix;
      let stable = true;
      let historySize = 0;
      const resource = db.prepare("SELECT 1 FROM resource_blobs WHERE id=?");
      const verifyResources = (references: readonly string[]) => {
        for (const reference of references)
          if (!resource.get(resourceReferenceId(reference)))
            throw new Error("会话原件或附件资源清单缺失，原文件保留");
      };
      try {
        const receipt =
          !sessionIds && historical && input.receipts
            ? await input.receipts.inspect(
                physical,
                "capture",
                id,
                path,
                witness,
                fingerprint,
                current
              )
            : undefined;
        if (receipt?.hit) {
          cache?.set(id, stamp);
          after = id;
          continue;
        }
        replicaWork(physical).sessionCaptureBytes += Number(observed.size);
        const pageRecords = sessionRecords(db, id, check, receipt?.observe);
        const result = await runSessionJob(
          { kind: "capture", id, path, witness, prefix },
          {
            page: async cursor => {
              appending = false;
              const page = await pageRecords(cursor);
              historySize += page.length;
              return page;
            },
            bytes: bytes => prepareReplicaBytes(bytes, access),
            resource: reference => prepareReplicaFileSource(reference, access),
            toolImage: async reference => {
              current();
              if (reference.startsWith(RESOURCE_REFERENCE_PREFIX)) {
                const blob = resourceReferenceId(reference);
                if (resource.get(blob)) return reference;
                // 清单可以独立于本机图片目录到达，目录时间不能作为缺件已解决的依据。
                missingManifests.add(blob);
                return;
              }
              const local = input.localPath(reference);
              if (!local || dirname(local) !== input.directory) return;
              try {
                if (!lstatSync(input.directory).isDirectory() || !lstatSync(local).isFile()) {
                  missingImages = true;
                  return;
                }
                return await input.files.importFile(local, current);
              } catch (error) {
                current();
                if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
                missingImages = true;
                return;
              }
            },
            read: async reference => {
              current();
              return input.read?.(reference);
            },
            verify: async references => {
              current();
              verifyResources(references);
            },
            commit: async records => {
              await setImmediate();
              let checked = false;
              const inserted = await replicaDatabaseBatch(db, historySize + records.length, () => {
                current();
                if (!checked) {
                  checked = true;
                  if (version() !== generation) {
                    stable = false;
                    if (appending) throw new Error(changedSessionInput + " 会话历史已变化");
                  }
                }
                const known = db.prepare(
                  "SELECT session_id,material FROM chat_session_records WHERE id=?"
                );
                const insert = db.prepare(
                  "INSERT INTO chat_session_records(id,session_id,material)VALUES(?,?,?)"
                );
                let count = 0;
                for (const record of records) {
                  const material: SessionLogRecord = JSON.parse(record.material);
                  verifyResources(sessionRecordResources(material));
                  const existing = known.get(record.id) as
                    | { session_id: string; material: string }
                    | undefined;
                  if (existing) {
                    if (existing.session_id !== id || existing.material !== record.material)
                      throw new Error("会话日志不可变材料存在矛盾");
                  } else {
                    insert.run(record.id, id, record.material);
                    count++;
                  }
                }
                return count;
              });
              const committed = version();
              if (committed.split(":")[0] !== generation.split(":")[0]) stable = false;
              generation = committed;
              historySize += inserted;
              return inserted;
            },
          }
        );
        current();
        if (!result || !("prepared" in result)) throw new Error("REPLICA_SESSION_CAPTURE_INVALID");
        if (
          cache &&
          result.prefix &&
          !missingImages &&
          !missingManifests.size &&
          stable &&
          generation === version()
        )
          lastPrefix.set(cache, { id, db, version: generation, prefix: result.prefix });
        receipt?.accept({
          complete: !missingManifests.size && !missingImages && !result.prepared && !appending,
          recheck: !stable || generation !== version(),
        });
        prepared += result.prepared;
        if (missingManifests.size) {
          if (missingImages || missingManifests.size > 128) cache?.delete(id);
          else cache?.set(id, pending + JSON.stringify([...missingManifests]));
        } else cache?.set(id, stamp + (missingImages ? ":images:" + imageDirectoryStamp() : ""));
      } catch (error) {
        // 活动会话并发追加只作废本轮候选。删除前保全及旧库准备仍必须成功。
        if (
          !input.deferChanged ||
          sessionIds ||
          !(error instanceof Error) ||
          !error.message.startsWith(changedSessionInput)
        )
          throw error;
        check();
        cache?.delete(id);
        input.deferChanged(id);
      }
      after = id;
      await setImmediate();
    }
  }
}

async function rejectCapture(): Promise<never> {
  throw new Error("会话接收不能修改原始记录");
}

export async function receiveMediaSessionLogs(
  db: Database.Database,
  input: {
    readonly source: string;
    readonly check: () => void;
    readonly read: (reference: string) => Promise<Uint8Array | undefined>;
    readonly install: (
      path: string,
      staged: StagedSessionProjection,
      check: () => void
    ) => Promise<boolean>;
    readonly cache: Map<string, string>;
    readonly receipts?: SessionReceipts;
    readonly deferred?: ReadonlySet<string>;
    readonly shouldYield?: () => boolean;
  }
): Promise<void> {
  const scope = sessionCaptureCheck(db, input.source, input.check);
  const directory = chatSessionDirOfDb(db);
  if (!directory || db.inTransaction)
    throw new Error("PDF会话接收需要原持久连接且不能持有业务写锁");
  const rows = db
    .prepare(
      "SELECT id,session_file,cwd,message_count FROM chat_session WHERE scope IN ('pdf-chat','audio-note-chat','video-note-chat','main-chat','vibe-learning-chat','content-chat') ORDER BY id"
    )
    .all() as {
    id: string;
    session_file: string;
    cwd: string;
    message_count: number | bigint;
  }[];
  let slice = performance.now();
  for (const row of rows) {
    if (input.shouldYield && performance.now() - slice >= 12) {
      await setImmediate();
      slice = performance.now();
    }
    scope();
    if (input.shouldYield?.()) return;
    if (input.deferred?.has(row.id)) continue;
    const path = resolveSessionFile(directory, row.session_file);
    const witness = () => sessionFileWitness(path);
    const readCount = db
      .prepare("SELECT COUNT(*) FROM chat_session_records WHERE session_id=?")
      .pluck();
    const count = readCount.get(row.id);
    const version = db.pragma("data_version", { simple: true });
    const stamp = (file: string) =>
      JSON.stringify([row.session_file, row.cwd, String(count), file, String(version)]);
    const observed = witness();
    if (input.cache.get(row.id) === stamp(observed) || !count) continue;
    const check = () => {
      scope();
      const current = db
        .prepare(
          "SELECT session_file,cwd FROM chat_session WHERE id=? AND scope IN ('pdf-chat','audio-note-chat','video-note-chat','main-chat','vibe-learning-chat','content-chat')"
        )
        .get(row.id) as { session_file: string; cwd: string } | undefined;
      if (current?.session_file !== row.session_file || current.cwd !== row.cwd)
        throw new Error("PDF会话接收所属目录已变化，原文件保留");
    };
    const receipt = await input.receipts?.inspect(
      replicaDatabasePhysicalConnection(db),
      "receive",
      row.id,
      path,
      observed,
      JSON.stringify([row.session_file, row.cwd, String(row.message_count)]),
      check
    );
    if (receipt?.hit) {
      if (
        readCount.get(row.id) === count &&
        db.pragma("data_version", { simple: true }) === version
      ) {
        input.cache.set(row.id, stamp(observed));
        continue;
      }
    }
    const result = await runSessionJob(
      { kind: "receive", id: row.id, path, witness: observed, cwd: row.cwd },
      {
        page: sessionRecords(db, row.id, check, receipt?.observe),
        read: async reference => {
          check();
          return input.read(reference);
        },
        commit: rejectCapture,
        verify: rejectCapture,
        bytes: rejectCapture,
        resource: rejectCapture,
        toolImage: rejectCapture,
      }
    );
    if (!result || "prepared" in result) continue;
    const staged = result.replacement;
    // 同库受管日志只追加。安装前后还须排除另一连接替换同数量的记录。
    const checkRecords = () => {
      check();
      if (
        readCount.get(row.id) !== count ||
        db.pragma("data_version", { simple: true }) !== version
      )
        throw new Error(changedSessionInput + " 会话记录接收期间已变化，请重试");
    };
    try {
      checkRecords();
      if (observed !== witness()) continue;
      diagnoseReplicaDatabase(db, "plan", "prepared", {
        branches: result.branches,
        chat: 1,
        scopeHash: replicaDiagnosticId(row.id),
        tables: ["chat_session_records"],
      });
      let installed = observed;
      if (staged) {
        if (!(await input.install(path, staged, checkRecords))) continue;
        checkRecords();
        installed = witness();
        if (!(await verifySessionFile(path, installed, staged.after))) continue;
        checkRecords();
        if (installed !== witness()) continue;
      }
      if (result.messages !== undefined) {
        db.prepare(
          "UPDATE chat_session SET message_count=? WHERE id=? AND message_count IS NOT ?"
        ).run(result.messages, row.id, result.messages);
      }
      if (
        !staged &&
        (result.messages === undefined || result.messages === Number(row.message_count))
      )
        receipt?.accept({ complete: true });
      input.cache.set(row.id, stamp(installed));
    } finally {
      if (staged) discardSessionProjection(path, staged);
    }
  }
  const seen = new Set(rows.map(row => row.id));
  for (const id of input.cache.keys()) if (!seen.has(id)) input.cache.delete(id);
}

export const readSessionResource = async (
  files: {
    resolve(reference: string, check: () => void, purpose: "session"): Promise<string | undefined>;
  },
  reference: string,
  check: () => void
): Promise<Uint8Array | undefined> => {
  check();
  const path = await files.resolve(reference, check, "session");
  const bytes = path ? await readFile(path) : undefined;
  check();
  return bytes;
};

export async function prepareLegacyPdfAnnotations(
  db: Database.Database,
  input: { readonly source: string; readonly access: InlineDocumentPreparation }
): Promise<{ prepared: number; recovered: number }> {
  if (db.inTransaction) throw new Error("PDF 批注准备不能持有业务写锁");
  const check = preparationCheck(db, input.source, input.access.check);
  const archive = new RecoveryRowStore(db, input.source, new Set(["pdf_annotations"]));
  let after: string | null = null,
    prepared = 0,
    recovered = 0;
  while (true) {
    const rows = db.transaction(() => {
      check();
      return (
        db.prepare(annotationPage).all({ after, limit: 16 }) as Omit<
          LegacyPdfAnnotation,
          "fingerprint"
        >[]
      ).map(raw => {
        const row = { ...raw };
        for (const key of ["annotationKey", "annotation", "notes", "areaData"] as const) {
          try {
            row[key] =
              raw[key] === null
                ? null
                : new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
                    raw[key] as unknown as Uint8Array
                  );
          } catch {
            row[key] = null;
            Object.assign(row, { invalid: 1 });
          }
        }
        return {
          ...row,
          fingerprint: archive.fingerprint({ table: "pdf_annotations", key: [BigInt(row.id)] }),
        };
      });
    })();
    if (!rows.length) return { prepared, recovered };
    for (const row of rows) {
      const ref = { table: "pdf_annotations", key: [BigInt(row.id)] };
      const current = () => {
        check();
        if (db.transaction(() => archive.fingerprint(ref))() !== row.fingerprint)
          throw new Error("PDF 批注准备期间原行已变化，请重新读取后重试");
      };
      const result = await prepareLegacyPdfAnnotation(row, input.source, {
        ...input.access,
        check: current,
      });
      current();
      db.transaction(() => {
        current();
        if ("value" in result) {
          const value = result.value;
          if (
            value.annotationKey === row.annotationKey &&
            value.notes === row.notes &&
            value.areaData === row.areaData
          )
            return;
          if (
            !db
              .prepare("SELECT 1 FROM pdf_annotations a JOIN pdfs p ON p.id=a.pdf_id WHERE a.id=?")
              .get(BigInt(row.id))
          )
            throw new Error("PDF 批注拥有者已变化，原行保留");
          archive.capture(ref, "legacy-pdf-annotation", `pdf_annotations:${row.id}`);
          db.prepare(
            "UPDATE pdf_annotations SET annotation_key=?,notes=?,area_data=? WHERE id=?"
          ).run(value.annotationKey, value.notes, value.areaData, BigInt(row.id));
          prepared++;
        } else {
          archive.capture(ref, result.reason, `pdf_annotations:${row.id}`);
          db.prepare("DELETE FROM pdf_annotations WHERE id=?").run(BigInt(row.id));
          recovered++;
        }
        check();
      })();
      after = row.id;
    }
    await setImmediate();
  }
}

/** 失去拥有者或已损坏的旧书签以原 SQL 行参与复制，不用猜测其原 PDF。 */
export function prepareLegacyPdfBookmarks(
  db: Database.Database,
  input: { readonly source: string; readonly check: () => void; readonly limit?: number }
): { recovered: readonly string[]; hasMore: boolean } {
  const limit = input.limit ?? 16;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 64)
    throw new Error("PDF 书签准备分页预算无效");
  if (db.inTransaction) throw new Error("PDF 书签准备不能嵌套业务事务");
  const check = preparationCheck(db, input.source, input.check);
  return db.transaction(() => {
    check();
    const rows = db
      .prepare(pendingBookmarks)
      .safeIntegers(true)
      .all(limit + 1) as { id: bigint; orphan: bigint }[];
    const archive = new RecoveryRowStore(db, input.source, new Set(["pdf_bookmarks"]));
    const recovered = rows.slice(0, limit).map(row => {
      const original = archive.capture(
        { table: "pdf_bookmarks", key: [row.id] },
        row.orphan ? "orphan-pdf-bookmark" : "invalid-pdf-bookmark",
        `pdf_bookmarks:${row.id}`
      );
      db.prepare("DELETE FROM pdf_bookmarks WHERE id=?").run(row.id);
      return original.id;
    });
    check();
    return { recovered, hasMore: rows.length > limit };
  })();
}

/** 每行的原件保全和地址替换同事务提交；资源读取失败只需沿原行重试。 */
export async function prepareLegacyPdfSources(
  db: Database.Database,
  input: Parameters<typeof prepareReplicaFileSource>[1] & {
    readonly table?: "pdfs" | "ebooks";
    readonly source: string;
    readonly limit?: number;
    readonly after?: string;
  }
): Promise<{
  prepared: readonly { id: string; reference: string; original: string }[];
  unavailable: readonly string[];
  hasMore: boolean;
  after?: string;
}> {
  const table = input.table ?? "pdfs";
  const limit = input.limit ?? 16;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 64)
    throw new Error("PDF 资源准备分页预算无效");
  if (input.after !== undefined) readSqlValue({ kind: "integer", value: input.after });
  if (db.inTransaction) throw new Error("PDF 资源准备不能持有业务写锁");
  const check = preparationCheck(db, input.source, input.check);
  check();
  const archive = new RecoveryRowStore(db, input.source, new Set([table]));
  const rows = db.transaction(() => {
    check();
    return (
      db
        .prepare(sourcePage.replace("FROM pdfs", `FROM ${table}`))
        .all({ after: input.after ?? null, limit: limit + 1 }) as {
        id: string;
        reference: Buffer;
        invalid: number;
        original_unavailable: number;
      }[]
    ).map(row => ({
      ...row,
      fingerprint: archive.fingerprint({ table, key: [BigInt(row.id)] }),
    }));
  })();
  const prepared: { id: string; reference: string; original: string }[] = [];
  const unavailable: string[] = [];
  for (const row of rows.slice(0, limit)) {
    check();
    let source: string;
    try {
      if (row.invalid) throw new Error("storage class");
      source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(row.reference);
    } catch {
      throw new Error("旧 PDF 来源文本损坏，原行和文件保留");
    }
    if (row.original_unavailable) {
      unavailable.push(row.id);
      continue;
    }
    if (source.startsWith(RESOURCE_REFERENCE_PREFIX)) {
      if (!db.prepare("SELECT 1 FROM resource_blobs WHERE id=?").get(resourceReferenceId(source)))
        throw new Error("PDF 资源清单缺失，原引用保留");
      continue;
    }
    const ref = { table, key: [BigInt(row.id)] };
    const fingerprint = () => db.transaction(() => archive.fingerprint(ref))();
    const current = () => {
      check();
      if (fingerprint() !== row.fingerprint)
        throw new Error("PDF 资源准备期间原行已变化，请重新读取后重试");
    };
    const reference = await prepareReplicaFileSource(source, { ...input, check: current });
    current();
    const original = db.transaction(() => {
      current();
      const record = archive.capture(ref, "legacy-pdf-source", `${table}:${row.id}`);
      db.prepare(`UPDATE ${table} SET file_path=? WHERE id=?`).run(reference, BigInt(row.id));
      return record.id;
    })();
    prepared.push({ id: String(row.id), reference, original });
  }
  const hasMore = rows.length > limit;
  return { prepared, unavailable, hasMore, ...(hasMore ? { after: rows[limit - 1].id } : {}) };
}

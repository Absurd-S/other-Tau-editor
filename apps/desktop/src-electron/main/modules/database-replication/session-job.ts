import {
  fileFingerprint,
  stageSessionProjection,
  type StagedSessionProjection,
} from "./session-projection";
import { createHash } from "node:crypto";
import { sessionFileAppend } from "@tau/shared/session-file";
import { constants, lstatSync } from "node:fs";
import { open } from "node:fs/promises";
import { projectSessionMessages } from "@tau/ai/session";
import { canonicalJson } from "@tau/db-schema/replication";
import {
  sessionInlineBytes,
  sessionLogRecord,
  sessionRecordResources,
  type SessionLog,
  type SessionLogRecord,
} from "@tau/collaboration/replication";
import {
  isSessionProjectionCursor,
  newSessionLogRecords,
  prepareSessionRecords,
  projectSessionLog,
} from "@tau/database-replication/main/session-log";

export const changedSessionInput = "REPLICA_SESSION_INPUT_CHANGED:";
export type SessionJob = { id: string; path: string; witness: string } & (
  | { kind: "capture"; prefix?: SessionPrefix }
  | { kind: "receive"; cwd: string }
);
export type SessionRecordRow = { id: string; material: string };
export interface SessionRequests {
  page: [string, SessionRecordRow[]];
  commit: [SessionRecordRow[], number];
  verify: [string[], void];
  bytes: [Uint8Array, string];
  resource: [string, string];
  toolImage: [string, string | undefined];
  read: [string, Uint8Array | undefined];
}
export type SessionAccess = {
  [K in keyof SessionRequests]: (input: SessionRequests[K][0]) => Promise<SessionRequests[K][1]>;
};
export interface SessionProjection {
  branches: number;
  messages?: number;
  replacement?: StagedSessionProjection;
}

// 摘要只用来排除重复 ID，可能命中时仍按整个会话核对。
export interface SessionPrefix {
  witness: string;
  hash: string;
  nativeId: string;
  record: string;
  seen: Uint8Array;
}

function positions(id: string) {
  const hash = createHash("sha256").update(id).digest();
  return [0, 2, 4, 6].map(offset => hash.readUInt16LE(offset));
}

function remember(seen: Uint8Array, id: string) {
  for (const bit of positions(id)) seen[bit >>> 3] |= 1 << (bit & 7);
}

function prefixOf(
  witness: string,
  bytes: Uint8Array,
  keys: ReadonlyMap<string, string | null>,
  log: SessionLog
): SessionPrefix | undefined {
  if (bytes.at(-1) !== 10 || !keys.size) return;
  const seen = new Uint8Array(8192);
  let last = "";
  for (const id of keys.keys()) {
    remember(seen, id);
    last = id;
  }
  const record = keys.get(last);
  if (!record || last.length > 1024) return;
  for (const [id, item] of Object.entries(log)) {
    if (sessionRecordResources(item).length) return;
    remember(seen, id);
    remember(seen, item.nativeId);
  }
  return {
    nativeId: last,
    record,
    witness,
    hash: createHash("sha256").update(bytes).digest("hex"),
    seen,
  };
}

async function appendMessages(job: SessionJob, prefix: SessionPrefix) {
  const [device, inode, count] = prefix.witness.split(":");
  const size = Number(count);
  const [currentDevice, currentInode, currentSize] = job.witness.split(":");
  const extra = Number(currentSize) - size;
  if (
    device !== currentDevice ||
    inode !== currentInode ||
    !Number.isSafeInteger(extra) ||
    extra <= 0 ||
    extra > sessionInlineBytes
  )
    return;
  const file = await open(job.path, constants.O_RDONLY | constants.O_NOFOLLOW);
  const hash = createHash("sha256");
  const tail = Buffer.allocUnsafe(extra);
  try {
    const current = async () => {
      const info = await file.stat({ bigint: true });
      if (!info.isFile() || fileFingerprint(info) !== job.witness)
        throw new Error(changedSessionInput + " 追加期间会话文件已变化");
    };
    await current();
    // 文件也能被外部程序原位改写。不能仅凭 inode 和长度认定旧字节未变。
    const chunk = Buffer.allocUnsafe(Math.min(size, 128 * 1024));
    for (let offset = 0; offset < size;) {
      const { bytesRead } = await file.read(
        chunk,
        0,
        Math.min(chunk.length, size - offset),
        offset
      );
      if (!bytesRead) return;
      hash.update(chunk.subarray(0, bytesRead));
      offset += bytesRead;
    }
    if (hash.copy().digest("hex") !== prefix.hash) return;
    if ((await file.read(tail, 0, extra, size)).bytesRead !== extra) return;
    await current();
  } finally {
    await file.close();
  }
  const seen = Uint8Array.from(prefix.seen);
  let { nativeId, record } = prefix;
  const rows: SessionRecordRow[] = [];
  try {
    for (const { entry, text } of sessionFileAppend(tail, nativeId)) {
      if (
        entry.type !== "message" ||
        entry.parentId !== nativeId ||
        !["assistant", "user"].includes(String((entry.message as { role: string }).role)) ||
        entry.id.startsWith("replica_cursor_") ||
        entry.id.length > 1024 ||
        positions(entry.id).every(bit => seen[bit >>> 3] & (1 << (bit & 7)))
      )
        return;
      const value: SessionLogRecord = {
        session: job.id,
        kind: "entry",
        nativeId: entry.id,
        parent: record,
        links: {},
        line: text,
        assets: {},
        unverifiedAssets: [],
      };
      record = Object.keys(sessionLogRecord(value))[0];
      nativeId = entry.id;
      remember(seen, nativeId);
      remember(seen, record);
      rows.push({ id: record, material: canonicalJson(value) });
      if (rows.length > 32) return;
    }
  } catch {
    // 跨分支父节点和损坏尾部需要完整解析器裁定。
    return;
  }
  if (!rows.length) return;
  return {
    rows,
    prefix:
      tail.at(-1) === 10
        ? { nativeId, record, witness: job.witness, hash: hash.update(tail).digest("hex"), seen }
        : undefined,
  };
}

async function original(job: SessionJob) {
  if (job.witness === "missing") return;
  const file = await open(job.path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const verify = async () => {
      const info = await file.stat({ bigint: true });
      if (!info.isFile() || fileFingerprint(info) !== job.witness)
        throw new Error(changedSessionInput + " 会话文件读取期间已变化，请重试");
    };
    await verify();
    const bytes = await file.readFile();
    await verify();
    return bytes;
  } finally {
    await file.close();
  }
}

export type SessionPhase = "parse" | "compare" | "project";
export async function processSessionJob(
  job: SessionJob,
  access: SessionAccess,
  report: (phase: SessionPhase) => void
) {
  if (job.kind === "capture" && job.prefix) {
    report("compare");
    const added = await appendMessages(job, job.prefix);
    if (added) return { prepared: await access.commit(added.rows), prefix: added.prefix };
  }
  const records: Record<string, SessionLogRecord> = Object.create(null);
  let cursor = "";
  for (;;) {
    const page = await access.page(cursor);
    if (!page.length) break;
    for (const row of page) {
      const record = JSON.parse(row.material);
      if (job.kind === "capture" && canonicalJson(record) !== row.material)
        throw new Error("会话日志不可变材料存在矛盾");
      records[row.id] = record;
      cursor = row.id;
    }
  }
  report("parse");
  const before = await original(job);
  // 长会话处理中尽早放弃已过期的输入。提交与安装前仍由原连接独立复核。
  let checked = performance.now();
  const check = () => {
    if (!before || performance.now() - checked < 100) return;
    checked = performance.now();
    if (fileFingerprint(lstatSync(job.path, { bigint: true })) !== job.witness)
      throw new Error(changedSessionInput + " 会话文件读取期间已变化，请重试");
  };
  if (job.kind === "capture") {
    if (!before) throw new Error("会话文件缺失，原资料保留");
    report("compare");
    let keys: ReadonlyMap<string, string | null> | undefined;
    const log = await prepareSessionRecords(job.id, before, records, {
      onPrefix: value => {
        keys = value;
      },
      ...access,
      check,
      read: async reference => {
        const bytes = await access.read(reference);
        if (!bytes) throw new Error("会话接收原字节尚未就绪，原文件保留");
        return bytes;
      },
    });
    const resources = new Set<string>();
    for (const record of Object.values(records))
      for (const reference of sessionRecordResources(record)) {
        resources.add(reference);
        if (resources.size === 256) {
          await access.verify([...resources]);
          resources.clear();
        }
      }
    if (resources.size) await access.verify([...resources]);
    const added = newSessionLogRecords(log, new Set(Object.keys(records)));
    let prepared = 0;
    // 先提交依赖，重试可从已保全的前缀继续。
    for (let start = 0; start < added.length;) {
      let end = start,
        size = 0;
      while (end < added.length && end - start < 64) {
        const bytes = Buffer.byteLength(added[end].material);
        if (bytes > 1024 * 1024) throw new Error("会话记录超过提交预算，原文件保留");
        if (end !== start && size + bytes > 512 * 1024) break;
        size += bytes;
        end++;
      }
      prepared += await access.commit(added.slice(start, end));
      start = end;
    }
    return { prepared, prefix: keys && prefixOf(job.witness, before, keys, log) };
  }
  report("project");
  const projection: SessionProjection = { branches: 0 };
  const after = await projectSessionLog(job.id, records, before, job.cwd, {
    check,
    read: access.read,
    onBranches: value => {
      projection.branches = value;
    },
    onDocument: document => {
      if (isSessionProjectionCursor(document.entries.at(-1)))
        projection.messages = projectSessionMessages(document).filter(
          message => message.role === "user"
        ).length;
    },
  });
  if (!after) return;
  if (!before?.equals(after))
    projection.replacement = stageSessionProjection(job.path, before, after);
  return projection;
}

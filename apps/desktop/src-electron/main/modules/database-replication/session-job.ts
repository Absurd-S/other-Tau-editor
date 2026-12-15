import { constants, lstatSync, type BigIntStats } from "node:fs";
import { open } from "node:fs/promises";
import { parseSessionFile, projectSessionMessages } from "@tau/ai/session";
import { canonicalJson } from "@tau/db-schema/replication";
import { sessionRecordResources, type SessionLogRecord } from "@tau/collaboration/replication";
import {
  isSessionProjectionCursor,
  newSessionLogRecords,
  prepareSessionRecords,
  projectSessionLog,
} from "@tau/database-replication/main/session-log";

export const changedSessionInput = "REPLICA_SESSION_INPUT_CHANGED:";
export const fileFingerprint = (info: BigIntStats) =>
  [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].map(String).join(":");

export type SessionJob = { id: string; path: string; witness: string } & (
  | { kind: "capture" }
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
  replacement?: { before?: Uint8Array; after: Uint8Array };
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
    const log = await prepareSessionRecords(job.id, before, records, {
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
    return { prepared };
  }
  report("project");
  let branches = 0;
  const after = await projectSessionLog(job.id, records, before, job.cwd, {
    check,
    read: access.read,
    onBranches: value => {
      branches = value;
    },
  });
  if (!after) return;
  const document = parseSessionFile(new TextDecoder("utf-8", { fatal: true }).decode(after));
  const projection: SessionProjection = { branches };
  if (isSessionProjectionCursor(document.entries.at(-1)))
    projection.messages = projectSessionMessages(document).filter(
      message => message.role === "user"
    ).length;
  if (!before?.equals(after)) projection.replacement = { before, after };
  return projection;
}

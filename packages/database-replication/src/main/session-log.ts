import { parseSessionFile, type SessionEntry } from "@tau/ai/session";
import {
  readSessionLog,
  sessionLogRecord,
  type SessionLog,
  type SessionLogRecord,
} from "@tau/collaboration/replication";
import { canonicalJson, readObject } from "@tau/db-schema/replication";

export interface SessionLogPreparation {
  original(): Promise<string>;
  bytes(bytes: Uint8Array): Promise<string>;
  resource(reference: string): Promise<string>;
  check(): void;
}

function entryLinks(entry: SessionEntry, keys: ReadonlyMap<string, string>) {
  const links: Record<string, string> = Object.create(null);
  const add = (path: string, target: unknown) => {
    if (target === null || target === undefined) return;
    const key = typeof target === "string" ? keys.get(target) : undefined;
    if (!key) throw new Error("会话记录引用未知历史，原文件保留");
    links[path] = key;
  };
  if (entry.type === "context_edit" || entry.type === "label") add("targetId", entry.targetId);
  if (entry.type === "compaction") add("firstKeptEntryId", entry.firstKeptEntryId);
  if (entry.type === "branch_summary") add("fromId", entry.fromId);
  return links;
}

async function entryAssets(entry: SessionEntry, access: SessionLogPreparation) {
  const assets: Record<string, string> = Object.create(null);
  const unverifiedAssets: string[] = [];
  if (entry.type !== "custom" || entry.customType !== "desktop-display")
    return { assets, unverifiedAssets };
  const data = readObject(entry.data);
  if (!Array.isArray(data.content)) throw new Error("会话展示记录缺少内容，原文件保留");
  for (const [index, raw] of data.content.entries()) {
    const item = readObject(raw);
    const archive = async (field: string) => {
      const reference = item[field];
      if (typeof reference !== "string" || !reference) throw new Error("会话附件引用无效");
      if (
        field === "image" &&
        (reference.startsWith("data:image/") ||
          (reference.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(reference)))
      )
        return;
      access.check();
      const path = `data.content.${index}.${field}`;
      assets[path] = await access.resource(reference);
      if (!reference.startsWith("tau-resource:")) unverifiedAssets.push(path);
    };
    if (item.type === "file") await archive("file");
    if (item.type === "image") {
      await archive("image");
      if (item.path) await archive("path");
    }
  }
  return { assets, unverifiedAssets };
}

/** 原文件只在首次接管归档；后继输入保留旧记录，只增加新的原字节和内部引用。 */
export async function prepareSessionLog(
  session: string,
  bytes: Uint8Array,
  previous: string,
  access: SessionLogPreparation
): Promise<string> {
  access.check();
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const document = parseSessionFile(text);
  if (document.header.id !== session || document.diagnostics.length)
    throw new Error("会话文件身份不一致或尾部未完成，原文件保留");
  const before = readSessionLog(JSON.parse(previous));
  if (Object.values(before).some(record => record.session !== session))
    throw new Error("会话材料拥有者不一致，原资料保留");
  const signature = (record: Pick<SessionLogRecord, "nativeId" | "blob" | "parent" | "links">) =>
    canonicalJson([record.nativeId, record.blob, record.parent, record.links]);
  const oldEntries = new Map(
    Object.values(before)
      .filter(record => record.kind === "entry")
      .map(record => [signature(record), record])
  );
  const log: Record<string, SessionLogRecord> = Object.assign(Object.create(null), before);
  const lines = text.split("\n").filter(line => line.trim());
  const append = (record: SessionLogRecord) => {
    const item = sessionLogRecord(record);
    Object.assign(log, item);
    return Object.keys(item)[0];
  };
  const base = {
    session,
    nativeId: session,
    parent: null,
    links: {},
    assets: {},
    unverifiedAssets: [],
  } as const;
  if (!Object.values(before).some(record => record.kind === "original"))
    append({ ...base, kind: "original", blob: await access.original() });
  append({ ...base, kind: "header", blob: await access.bytes(new TextEncoder().encode(lines[0])) });
  const keys = new Map<string, string>();
  for (const [index, entry] of document.entries.entries()) {
    access.check();
    const parent = entry.parentId === null ? null : keys.get(entry.parentId);
    if (parent === undefined) throw new Error("会话记录父节点缺失，原文件保留");
    const links = entryLinks(entry, keys);
    const blob = await access.bytes(new TextEncoder().encode(lines[index + 1]));
    const old = oldEntries.get(signature({ nativeId: entry.id, blob, parent, links }));
    const material = old
      ? { assets: old.assets, unverifiedAssets: old.unverifiedAssets }
      : await entryAssets(entry, access);
    keys.set(
      entry.id,
      append({ session, kind: "entry", nativeId: entry.id, parent, links, blob, ...material })
    );
  }
  access.check();
  for (const record of Object.values(log))
    for (const target of [
      ...Object.values(record.links),
      ...(record.parent ? [record.parent] : []),
    ])
      if (log[target]?.kind !== "entry" || log[target].session !== session)
        throw new Error("会话材料缺少同会话历史引用，原资料保留");
  return canonicalJson(readSessionLog(log) satisfies SessionLog);
}

/** 分页提交先写依赖，重试只补不存在的不可变记录。 */
export function newSessionLogRecords(log: SessionLog, known: ReadonlySet<string>) {
  const pending = new Map(Object.entries(log).filter(([id]) => !known.has(id)));
  const degrees = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  const ready: string[] = [];
  for (const [id, record] of pending) {
    const targets = new Set([
      ...Object.values(record.links),
      ...(record.parent ? [record.parent] : []),
    ]);
    let degree = 0;
    for (const target of targets) {
      if (log[target]?.kind !== "entry" || log[target].session !== record.session)
        throw new Error("会话材料缺少同会话历史引用，原资料保留");
      if (pending.has(target)) {
        degree++;
        const list = dependents.get(target) ?? [];
        list.push(id);
        dependents.set(target, list);
      }
    }
    degrees.set(id, degree);
    if (!degree) ready.push(id);
  }
  const records: { id: string; material: string }[] = [];
  for (let index = 0; index < ready.length; index++) {
    const id = ready[index];
    records.push({ id, material: canonicalJson(pending.get(id)) });
    for (const child of dependents.get(id) ?? []) {
      const degree = degrees.get(child);
      if (degree === undefined) throw new Error("会话历史引用依赖缺失");
      degrees.set(child, degree - 1);
      if (degree === 1) ready.push(child);
    }
  }
  if (records.length !== pending.size) throw new Error("会话历史引用成环，原资料保留");
  return records;
}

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
  read?(reference: string): Promise<Uint8Array>;
  check(): void;
}

export function isSessionProjectionCursor(input: unknown): boolean {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  const entry = input as Record<string, unknown>,
    data = entry.data;
  return (
    entry.type === "custom" &&
    entry.customType === "desktop-leaf" &&
    typeof entry.id === "string" &&
    entry.id.startsWith("replica_cursor_") &&
    data !== null &&
    typeof data === "object" &&
    !Array.isArray(data) &&
    (data as Record<string, unknown>).reason === "replica"
  );
}

function entryLinks(entry: SessionEntry, keys: ReadonlyMap<string, string | null>) {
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
  const entriesByNative = new Map<string, SessionLogRecord[]>();
  for (const record of oldEntries.values()) {
    const entries = entriesByNative.get(record.nativeId);
    if (entries) entries.push(record);
    else entriesByNative.set(record.nativeId, [record]);
  }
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
  const hasOriginal = Object.values(before).some(record => record.kind === "original");
  if (
    !hasOriginal &&
    document.entries.some(
      entry => isSessionProjectionCursor(entry) || before[entry.id]?.kind === "entry"
    )
  )
    throw new Error("接收会话的原始材料尚未到齐，原文件保留");
  if (!hasOriginal) append({ ...base, kind: "original", blob: await access.original() });
  let knownHeader = false;
  if (access.read) {
    const header: Record<string, unknown> = { ...document.header };
    delete header.cwd;
    delete header.parentSession;
    for (const record of Object.values(before).filter(record => record.kind === "header")) {
      const original = readObject(
        JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await access.read(record.blob)))
      );
      delete original.cwd;
      delete original.parentSession;
      if (canonicalJson(header) === canonicalJson(original)) {
        knownHeader = true;
        break;
      }
    }
  }
  if (!knownHeader)
    append({
      ...base,
      kind: "header",
      blob: await access.bytes(new TextEncoder().encode(lines[0])),
    });
  const keys = new Map<string, string | null>();
  for (const [index, entry] of document.entries.entries()) {
    access.check();
    const cursor = sessionLogCursor(entry, keys, before);
    if (cursor !== undefined) {
      keys.set(entry.id, cursor);
      continue;
    }
    const parent = entry.parentId === null ? null : keys.get(entry.parentId);
    if (parent === undefined) throw new Error("会话记录父节点缺失，原文件保留");
    const links = entryLinks(entry, keys);
    const projected = before[entry.id];
    if (projected?.kind === "entry") {
      if (!access.read) throw new Error("会话接收原字节尚未就绪，原文件保留");
      const raw = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(await access.read(projected.blob))
      );
      if (!matchesSessionProjection(entry, projected, parent, links, raw))
        throw new Error("会话接收投影与原件矛盾，原文件保留");
      keys.set(entry.id, entry.id);
      continue;
    }
    const raw = new TextEncoder().encode(lines[index + 1]);
    let blob: string | undefined;
    if (access.read)
      for (const record of entriesByNative.get(entry.id) ?? []) {
        if (record.parent !== parent || canonicalJson(record.links) !== canonicalJson(links))
          continue;
        const original = await access.read(record.blob).catch(() => undefined);
        access.check();
        if (
          original?.length === raw.length &&
          original.every((value, index) => value === raw[index])
        ) {
          blob = record.blob;
          break;
        }
      }
    blob ??= await access.bytes(raw);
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

function setSessionPath(input: Record<string, unknown>, path: string, value: unknown) {
  const parts = path.split(".");
  let current: Record<string, unknown> | unknown[] = input;
  if (parts.some(part => ["__proto__", "constructor", "prototype"].includes(part)))
    throw new Error("会话原件引用路径无效");
  for (const part of parts.slice(0, -1)) {
    if (!Object.hasOwn(current, part)) throw new Error("会话原件引用路径不存在");
    const next: unknown = (current as Record<string, unknown>)[part];
    if (!next || typeof next !== "object") throw new Error("会话原件引用路径无效");
    current = next as Record<string, unknown>;
  }
  const last = parts.at(-1);
  if (!last || !Object.hasOwn(current, last)) throw new Error("会话原件引用路径不存在");
  (current as Record<string, unknown>)[last] = value;
}

function matchesSessionProjection(
  entry: SessionEntry,
  record: SessionLogRecord,
  parent: string | null,
  links: Readonly<Record<string, string>>,
  raw: unknown
) {
  if (parent !== record.parent || canonicalJson(links) !== canonicalJson(record.links))
    return false;
  const expected = structuredClone(readObject(raw));
  expected.id = entry.id;
  expected.parentId = entry.parentId;
  for (const path of Object.keys(record.links)) setSessionPath(expected, path, entry[path]);
  for (const [path, reference] of Object.entries(record.assets))
    setSessionPath(expected, path, reference);
  return canonicalJson(expected) === canonicalJson(entry);
}

function sessionLogCursor(
  entry: SessionEntry,
  keys: ReadonlyMap<string, string | null>,
  log: SessionLog
): string | null | undefined {
  if (!entry.id.startsWith("replica_cursor_")) return undefined;
  const parent = entry.parentId === null ? null : keys.get(entry.parentId);
  const data = readObject(entry.data);
  const watermark = typeof data.watermark === "string" ? data.watermark : "";
  if (
    parent === undefined ||
    log[watermark]?.kind !== "entry" ||
    canonicalJson(entry) !==
      canonicalJson({
        type: "custom",
        id: `replica_cursor_${parent ?? "root"}_${watermark}`,
        parentId: entry.parentId,
        timestamp: entry.timestamp,
        customType: "desktop-leaf",
        data: { reason: "replica", watermark },
      })
  )
    throw new Error("会话本机分支投影无效，原文件保留");
  return parent;
}

/** SDK 文件只作接收投影；原字节与全局引用继续由不可变记录保管。 */
export async function projectSessionLog(
  session: string,
  input: SessionLog,
  current: Uint8Array | undefined,
  cwd: string,
  access: {
    read(reference: string): Promise<Uint8Array | undefined>;
    check(): void;
    onBranches?(branches: number): void;
  }
): Promise<Uint8Array | undefined> {
  const log = readSessionLog(input);
  if (Object.values(log).some(record => record.session !== session))
    throw new Error("会话接收材料属于另一会话");
  if (!Object.values(log).some(record => record.kind === "original")) return undefined;
  const children = new Map<string | null, number>();
  for (const record of Object.values(log))
    if (record.kind === "entry")
      children.set(record.parent, (children.get(record.parent) ?? 0) + 1);
  const branches = [...children.values()].reduce((sum, count) => sum + Math.max(0, count - 1), 0);
  if (branches) access.onBranches?.(branches);
  const raw = new Map<string, Uint8Array>();
  const nativeEntries = new Map<string, string[]>();
  const records = Object.entries(log).filter(([, record]) => record.kind !== "original");
  // 原件相互独立，限定并发避免每条记录都等待一次公网往返。
  for (let offset = 0; offset < records.length; offset += 4) {
    access.check();
    const reads = await Promise.allSettled(
      records.slice(offset, offset + 4).map(async ([id, record]) => {
        access.check();
        return { id, record, bytes: await access.read(record.blob) };
      })
    );
    access.check();
    for (const result of reads) {
      if (result.status === "rejected") throw result.reason;
      const { id, record, bytes } = result.value;
      if (!bytes) return undefined;
      raw.set(id, bytes);
      if (record.kind === "entry") {
        const entries = nativeEntries.get(record.nativeId) ?? [];
        entries.push(id);
        nativeEntries.set(record.nativeId, entries);
      }
    }
  }
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const decoded = (id: string) => {
    const bytes = raw.get(id);
    if (!bytes) throw new Error("会话接收原件缺失");
    return decoder.decode(bytes);
  };
  const parsed = (id: string) => readObject(JSON.parse(decoded(id)));
  const known = new Map<string, string | null>();
  const ids = new Map<string, string>();
  let prefix: string,
    leaf: string | null = null,
    timestamp: string;
  if (current) {
    prefix = decoder.decode(current);
    const document = parseSessionFile(prefix);
    if (document.header.id !== session || document.diagnostics.length)
      throw new Error("会话本机原件身份或尾部无效，原文件保留");
    timestamp = document.header.timestamp;
    const lines = prefix.split("\n").filter(line => line.trim());
    for (const [index, entry] of document.entries.entries()) {
      const cursor = sessionLogCursor(entry, known, log);
      if (cursor !== undefined) {
        known.set(entry.id, cursor);
        leaf = entry.id;
        timestamp = entry.timestamp;
        continue;
      }
      const parent = entry.parentId === null ? null : known.get(entry.parentId);
      const links = entryLinks(entry, known);
      const candidates =
        log[entry.id]?.kind === "entry"
          ? [entry.id]
          : (nativeEntries.get(entry.id) ?? []).filter(id => decoded(id) === lines[index + 1]);
      const id = candidates.find(
        id =>
          parent !== undefined &&
          (id === entry.id
            ? matchesSessionProjection(entry, log[id], parent, links, parsed(id))
            : log[id].parent === parent && canonicalJson(log[id].links) === canonicalJson(links))
      );
      if (!id) throw new Error("会话本机记录尚未归档或已改写，原文件保留");
      known.set(entry.id, id);
      ids.set(id, entry.id);
      leaf = entry.id;
      timestamp = entry.timestamp;
    }
  } else {
    const header = Object.keys(log)
      .sort()
      .find(id => log[id].kind === "header");
    if (!header) return undefined;
    const value = parsed(header);
    if (value.type !== "session" || value.id !== session)
      throw new Error("会话接收文件头与目录不一致");
    value.cwd = cwd;
    delete value.parentSession;
    prefix = JSON.stringify(value) + "\n";
    timestamp = String(value.timestamp);
  }
  const pending = newSessionLogRecords(log, new Set(ids.keys())).filter(
    item => log[item.id].kind === "entry"
  );
  const final = pending.at(-1);
  if (!final) return current;
  const appended: string[] = [];
  for (const { id } of pending) {
    access.check();
    const record = log[id],
      entry = structuredClone(parsed(id));
    if (entry.id !== record.nativeId || entry.type === "session")
      throw new Error("会话接收原件身份与记录不一致");
    entry.id = id;
    entry.parentId = record.parent === null ? null : ids.get(record.parent);
    if (entry.parentId === undefined) throw new Error("会话接收缺少父节点");
    for (const [path, target] of Object.entries(record.links)) {
      const local = ids.get(target);
      if (!local) throw new Error("会话接收缺少内部引用");
      setSessionPath(entry, path, local);
    }
    for (const [path, reference] of Object.entries(record.assets))
      setSessionPath(entry, path, reference);
    ids.set(id, id);
    appended.push(JSON.stringify(entry));
  }
  {
    const initial = leaf === null ? null : known.get(leaf);
    if (initial === undefined) throw new Error("会话本机分支尚未接管");
    let parent: string | null = initial;
    const children = new Map<string | null, string[]>();
    for (const [id, record] of Object.entries(log)) {
      if (record.kind !== "entry") continue;
      const siblings = children.get(record.parent) ?? [];
      siblings.push(id);
      children.set(record.parent, siblings);
    }
    const added = new Set(pending.map(record => record.id));
    while (current) {
      const next: string[] = children.get(parent) ?? [];
      const child = next[0];
      if (next.length !== 1 || !child || !added.has(child)) break;
      parent = child;
      leaf = ids.get(child) ?? null;
      timestamp = String(parsed(child).timestamp);
    }
    if (!current) {
      const latest = pending
        .filter(record => !children.has(record.id))
        .map(record => ({ id: record.id, at: Date.parse(String(parsed(record.id).timestamp)) }))
        .sort(
          (left, right) =>
            left.at - right.at || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
        )
        .at(-1);
      if (!latest) throw new Error("会话接收缺少初始分支");
      parent = latest.id;
      leaf = ids.get(parent) ?? null;
      timestamp = String(parsed(parent).timestamp);
    }
    const watermark = final.id;
    const cursor = {
      type: "custom",
      id: `replica_cursor_${parent ?? "root"}_${watermark}`,
      parentId: leaf,
      timestamp,
      customType: "desktop-leaf",
      data: { reason: "replica", watermark },
    };
    appended.push(JSON.stringify(cursor));
  }
  const result = new TextEncoder().encode(
    prefix + (prefix.endsWith("\n") ? "" : "\n") + appended.join("\n") + "\n"
  );
  const document = parseSessionFile(decoder.decode(result));
  if (document.diagnostics.length) throw new Error("会话接收投影尾部不完整");
  access.check();
  return result;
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

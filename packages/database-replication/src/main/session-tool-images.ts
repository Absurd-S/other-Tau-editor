import { canonicalJson } from "@tau/db-schema/replication";
import type { SessionLog, SessionLogRecord } from "@tau/collaboration/replication";
import { isRecord } from "@tau/shared/session-file";

const prefix = "replica_tool_image_";
const asset = "data.url";

function images(entry: unknown) {
  if (!isRecord(entry)) return;
  const message = entry.message;
  if (entry.type !== "message" || !isRecord(message) || message.role !== "toolResult") return;
  if (!isRecord(message.details)) return;
  const render = message.details.render;
  const payload = isRecord(render) && render.payload;
  if (isRecord(payload) && Array.isArray(payload.images)) return payload.images;
  if (Array.isArray(message.details.images)) return message.details.images;
}

// 工具只可引用当前库资源目录下的图片，不能从提示词、工具文本或任意路径导入文件。
const managed = /^tau-resource:[a-f0-9]{64}$/;
function supported(url: unknown): url is string {
  return (
    typeof url === "string" &&
    (managed.test(url) ||
      /^~\/\.editor\/resources\/[\w-]+\.(?:png|jpe?g|gif|webp|avif|bmp)$/i.test(url))
  );
}

// 活动会话仍要求历史字节前缀相同，只有结构化图片路径允许替换为已保全的引用。
export function isToolImageProjection(before: string, after: string) {
  const lines = after.split("\n");
  const original = before.split("\n");
  if (lines.length < original.length) return false;
  if (before.endsWith("\n")) original.pop();
  return original.every((line, index) => {
    if (line === lines[index]) return true;
    if (!line.trim() || !lines[index]?.trim()) return false;
    const raw = JSON.parse(line);
    const from = images(raw),
      to = images(JSON.parse(lines[index]));
    if (!from || !to || from.length !== to.length) return false;
    let changed = false;
    for (const [slot, item] of from.entries()) {
      const url = to[slot]?.url;
      if (
        isRecord(item) &&
        supported(item.url) &&
        typeof url === "string" &&
        managed.test(url) &&
        item.url !== url
      ) {
        item.url = url;
        changed = true;
      }
    }
    return changed && JSON.stringify(raw) === lines[index];
  });
}

// 补件独立寻址，不能改写原消息摘要，否则其后所有消息都会变成另一条分支。
export class SessionToolImages {
  readonly supplements = new Set<string>();
  private readonly references = new Map<string, Set<string>>();

  constructor(log: SessionLog) {
    for (const [id, record] of Object.entries(log)) {
      if (!record.nativeId.startsWith(prefix) || !record.parent || record.kind !== "entry")
        continue;
      const index = record.nativeId.split("_").at(-1) ?? "";
      if (
        !/^(0|[1-9]\d*)$/.test(index) ||
        record.nativeId !== prefix + record.parent + "_" + index ||
        typeof record.line !== "string" ||
        !record.assets[asset]
      )
        continue;
      const raw = JSON.parse(record.line);
      if (
        !isRecord(raw) ||
        raw.type !== "custom" ||
        raw.customType !== "tau-tool-image" ||
        raw.id !== record.nativeId
      )
        continue;
      this.supplements.add(id);
      const refs = this.references.get(record.nativeId) ?? new Set<string>();
      refs.add(record.assets[asset]);
      this.references.set(record.nativeId, refs);
    }
  }

  async capture(
    entry: Record<string, unknown>,
    target: string,
    session: string,
    resolve: (url: string) => Promise<string | undefined>,
    append: (record: SessionLogRecord) => string
  ) {
    const items = images(entry);
    if (!items) return;
    for (const [index, item] of items.entries()) {
      if (!isRecord(item) || !supported(item.url)) continue;
      const nativeId = prefix + target + "_" + index;
      if (this.references.has(nativeId)) continue;
      const reference = await resolve(item.url);
      if (!reference) continue;
      const line = JSON.stringify({
        type: "custom",
        customType: "tau-tool-image",
        id: nativeId,
        parentId: target,
        timestamp: entry.timestamp,
        data: { url: item.url },
      });
      append({
        session,
        kind: "entry",
        nativeId,
        parent: target,
        links: {},
        line,
        assets: { [asset]: reference },
        unverifiedAssets: item.url === reference ? [] : [asset],
      });
    }
  }

  matchesNative(target: string, line: string, entry: Record<string, unknown>) {
    if (!images(entry)) return false;
    const raw = JSON.parse(line);
    return this.project(target, raw, entry) && canonicalJson(raw) === canonicalJson(entry);
  }

  // 旧投影可仍含原路径，也可已安装部分补件。只允许变更已登记的图片槽位。
  project(target: string, original: Record<string, unknown>, current?: Record<string, unknown>) {
    const items = images(original);
    if (!items) return false;
    const installed = current && images(current);
    let changed = false;
    for (const [index, item] of items.entries()) {
      if (!isRecord(item) || !supported(item.url)) continue;
      const refs = this.references.get(prefix + target + "_" + index);
      if (!refs) continue;
      const existing = installed?.[index]?.url;
      const url = current ? (refs.has(existing) ? existing : item.url) : [...refs].sort()[0];
      if (item.url !== url) {
        item.url = url;
        changed = true;
      }
    }
    return changed;
  }
}

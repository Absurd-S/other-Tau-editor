import {
  cacheRecoverySourceKey,
  CacheRecoveryMaterialError,
  readCacheRecoveryMaterial,
  type CacheRecoveryMaterial,
  type CacheRecoveryPage,
  type CacheRecoveryPort,
} from "./cache-recovery";
import type { CollaborationSession } from "./protocol";

export interface CacheRecoverySource {
  sourceKey: string;
  librarySourceId: string | null;
  documentId: string | null;
  createdAt: number | null;
}
export interface CacheRecoveryDiscoveryPort extends Pick<CacheRecoveryPort, "parts"> {
  unindexed(after: string, limit: number): Promise<CacheRecoveryPage<CacheRecoveryMaterial>>;
  index(material: CacheRecoveryMaterial, source: CacheRecoverySource): Promise<void>;
}
const selected = new Set(["id", "metadata"]);
const utf8 = new TextEncoder();
const identifier = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  utf8.encode(value).length <= 256 &&
  !value.includes("\0");

/** 索引只发现候选；实际接纳仍须重新核验原件和当前正文。 */
export async function indexCacheRecoveryPage(
  port: CacheRecoveryDiscoveryPort,
  after: string,
  limit: number,
  check: () => void
) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 64)
    throw new Error("缓存来源索引分页超过预算");
  check();
  const page = await port.unindexed(after, limit);
  check();
  if (page.entries.length > limit || (page.hasMore && page.after === after))
    throw new Error("缓存来源索引分页没有前进");
  for (const material of page.entries) {
    let source: CacheRecoverySource;
    try {
      if (material.table !== "sessions") throw new CacheRecoveryMaterialError("索引缺少会话原件");
      const row = await readCacheRecoveryMaterial(port, material, check, selected);
      if (typeof row.metadata !== "string" || !identifier(row.id)) continue;
      let metadata: CollaborationSession;
      try {
        metadata = JSON.parse(row.metadata);
      } catch {
        throw new CacheRecoveryMaterialError("原会话身份不可读");
      }
      if (!metadata || typeof metadata !== "object" || metadata.id !== row.id) continue;
      if (metadata.mode === "local") {
        const binding = metadata.source;
        if (
          !binding ||
          !identifier(binding.librarySourceId) ||
          !identifier(binding.contentDocumentId) ||
          !Number.isSafeInteger(binding.contentCreatedAt)
        )
          continue;
        source = {
          sourceKey: cacheRecoverySourceKey(metadata),
          librarySourceId: binding.librarySourceId,
          documentId: binding.contentDocumentId,
          createdAt: binding.contentCreatedAt,
        };
      } else {
        if (
          (metadata.mode !== undefined && metadata.mode !== "shared") ||
          typeof metadata.serverUrl !== "string" ||
          !metadata.serverUrl ||
          utf8.encode(metadata.serverUrl).length > 8192
        )
          continue;
        source = {
          sourceKey: cacheRecoverySourceKey(metadata),
          librarySourceId: null,
          documentId: null,
          createdAt: null,
        };
      }
    } catch (error) {
      if (!(error instanceof CacheRecoveryMaterialError)) throw error;
      continue;
    }
    if (utf8.encode(source.sourceKey).length > 16384) continue;
    check();
    await port.index(material, source);
    check();
  }
  return { after: page.after, hasMore: page.hasMore };
}

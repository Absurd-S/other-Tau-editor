import { readResourceManifest } from "@tau/db-schema/replication";
import { bytesHash } from "./objects";
import type { ReplicaObjectProvider } from "./transport";

export interface ReplicaResourceCachePort {
  collectionHeld?(): boolean | Promise<boolean>;
  inventory(): Promise<{
    usedBytes: number;
    candidates: readonly { id: string; manifest: string }[];
  }>;
  evict(id: string): Promise<number>;
}
export interface ReplicaResourceCacheResult {
  readonly usedBytes: number;
  readonly reclaimedBytes: number;
  readonly blocked: number;
}

/** 仅淘汰远端原字节已重新核验的本机副本；清单与远端对象始终保留。 */
export async function trimReplicaResourceCache(
  port: ReplicaResourceCachePort,
  provider: ReplicaObjectProvider,
  resourcesRoot: string,
  quotaBytes: number,
  check: () => void,
  objectName: (sha256: string) => string = sha256 => `${resourcesRoot}chunks/${sha256}.bin`
): Promise<ReplicaResourceCacheResult> {
  if (!Number.isSafeInteger(quotaBytes) || quotaBytes < 0)
    throw new Error("RESOURCE_CACHE_INVALID");
  check();
  const inventory = await port.inventory();
  let usedBytes = inventory.usedBytes,
    reclaimedBytes = 0,
    blocked = 0;
  if (!Number.isSafeInteger(usedBytes) || usedBytes < 0 || inventory.candidates.length > 16)
    throw new Error("RESOURCE_CACHE_INVALID");
  if (await port.collectionHeld?.())
    return { usedBytes, reclaimedBytes: 0, blocked: inventory.candidates.length };
  for (const candidate of inventory.candidates) {
    check();
    if (usedBytes <= quotaBytes) break;
    const manifest = readResourceManifest(JSON.parse(candidate.manifest), bytesHash);
    if (manifest.rootHash !== candidate.id) throw new Error("RESOURCE_CACHE_INVALID");
    let verified = true;
    for (const part of manifest.chunks) {
      const bytes = await provider.get(objectName(part.sha256));
      check();
      if (!bytes || bytes.byteLength !== part.size || bytesHash(bytes) !== part.sha256) {
        verified = false;
        break;
      }
    }
    if (!verified) {
      blocked++;
      continue;
    }
    const freed = await port.evict(candidate.id);
    check();
    if (!Number.isSafeInteger(freed) || freed < 0 || freed > usedBytes)
      throw new Error("RESOURCE_CACHE_INVALID");
    usedBytes -= freed;
    reclaimedBytes += freed;
  }
  return { usedBytes, reclaimedBytes, blocked };
}

import type { ReplicaResourceDownloadMode } from "./schedule";

export const REPLICA_RESOURCE_PAGE_LIMIT = 32;

export function replicaResourcePageBudget() {
  const deadline = performance.now() + 1000;
  return (examined: number) => examined === 0 || performance.now() < deadline;
}

export interface ReplicaResourceInventory {
  readonly usedBytes: number;
  readonly blobs: readonly string[];
  readonly chunks: readonly string[];
}
export function readReplicaResourceInventory(value: unknown): ReplicaResourceInventory {
  if (!value || typeof value !== "object") throw new Error("RESOURCE_CACHE_INVALID");
  const { usedBytes, blobs, chunks } = value as Record<string, unknown>;
  if (
    !Number.isSafeInteger(usedBytes) ||
    Number(usedBytes) < 0 ||
    ![blobs, chunks].every(
      items =>
        Array.isArray(items) &&
        items.every(id => typeof id === "string" && /^[a-f0-9]{64}$/.test(id))
    )
  )
    throw new Error("RESOURCE_CACHE_INVALID");
  return { usedBytes: Number(usedBytes), blobs: blobs as string[], chunks: chunks as string[] };
}

export function replicaResourceUploadSql(
  inventory: ReplicaResourceInventory,
  completed: ReadonlySet<string>
): string {
  const local = ["resource_blobs.id IN(SELECT blob_id FROM resource_local_files)"];
  if (inventory.blobs.length)
    local.push(
      `resource_blobs.id IN(SELECT value FROM json_each('${JSON.stringify(inventory.blobs)}'))`
    );
  if (inventory.chunks.length)
    local.push(`EXISTS(SELECT 1 FROM json_each(resource_blobs.manifest,'$.chunks') part
      WHERE json_extract(part.value,'$.sha256') IN(SELECT value FROM json_each('${JSON.stringify(inventory.chunks)}')))`);
  return `resource_blobs.id NOT IN(SELECT value FROM json_each('${JSON.stringify([...completed])}')) AND (${local.join(" OR ")})`;
}

export function replicaResourcePageSql(
  limit: number,
  fact: string,
  where: string,
  prefetch = false
): string {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > REPLICA_RESOURCE_PAGE_LIMIT)
    throw new Error("RESOURCE_INVALID: 资源同步分页超过预算");
  const order = prefetch
    ? "COALESCE(c.last_access,0) DESC,resource_blobs.rowid DESC"
    : "resource_blobs.rowid";
  return `WITH candidates AS MATERIALIZED(
    SELECT resource_blobs.id,COALESCE(length(CAST(manifest AS BLOB)),0)+256 AS bytes,
      ROW_NUMBER()OVER(ORDER BY ${order})AS position FROM resource_blobs
    LEFT JOIN replica_resource_cache c ON c.blob_id=resource_blobs.id
    WHERE (${fact}) AND (${where}) ORDER BY ${order} LIMIT ${limit}
  ),bounded AS(SELECT id,position,SUM(bytes)OVER(ORDER BY position)AS bytes FROM candidates)
  SELECT b.id,b.manifest FROM bounded JOIN resource_blobs b ON b.id=bounded.id
  WHERE bytes<=${4 * 1024 * 1024} OR position=1 ORDER BY position`;
}

export function replicaResourcePrefetchSql(marked: readonly string[], referenced: string): string {
  const available = `NOT EXISTS(SELECT 1 FROM resource_local_files f WHERE f.blob_id=resource_blobs.id)
    AND COALESCE(c.evicted,0)=0`;
  if (!marked.length) return available;
  return `${available} AND ((${referenced}) OR NOT EXISTS(
      SELECT 1 FROM json_each(resource_blobs.manifest,'$.chunks') part
      WHERE json_extract(part.value,'$.sha256') IN(SELECT value FROM json_each('${JSON.stringify(marked)}'))))`;
}

export class ReplicaResourcePrefetchYield extends Error {}

// 会话恢复需要原件，但缺件应留待下一轮，不能占用主动打开文件的退避时间。
export type ReplicaResourceRequest = boolean | "session";

/** 前台读取共享同一下载；后台在下个分块边界观察配置、前台和宿主让路信号。 */
export class ReplicaResourceDownloads {
  mode: ReplicaResourceDownloadMode = "on-demand";
  active = 0;
  private revision = 0;
  private readonly inFlight = new Map<string, { task: Promise<boolean>; session: boolean }>();
  configure(mode: ReplicaResourceDownloadMode): void {
    if (this.mode !== mode) this.revision++;
    this.mode = mode;
  }
  async foreground<T>(read: () => Promise<T>): Promise<T> {
    this.active++;
    this.revision++;
    try {
      return await read();
    } finally {
      this.active--;
    }
  }
  download(
    id: string,
    read: () => Promise<boolean>,
    requested: ReplicaResourceRequest = false
  ): Promise<boolean> {
    const known = this.inFlight.get(id);
    if (known) {
      if (requested === true && known.session)
        return known.task.then(ready => ready || this.download(id, read, requested));
      return known.task;
    }
    const task = read().finally(() => {
      if (this.inFlight.get(id)?.task === task) this.inFlight.delete(id);
    });
    this.inFlight.set(id, { task, session: requested === "session" });
    return task;
  }
  prefetchCheck(check: () => void, allowed: () => boolean, withinBudget: () => boolean) {
    const revision = this.revision;
    return () => {
      check();
      if (
        this.mode !== "idle-prefetch" ||
        this.active ||
        this.revision !== revision ||
        !allowed() ||
        !withinBudget()
      )
        throw new ReplicaResourcePrefetchYield();
    };
  }
}

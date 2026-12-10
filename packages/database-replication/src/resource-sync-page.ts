export const REPLICA_RESOURCE_PAGE_LIMIT = 32;

export function replicaResourcePageBudget() {
  const deadline = performance.now() + 1000;
  return (examined: number) => examined === 0 || performance.now() < deadline;
}

export function replicaResourcePageSql(after: string, limit: number, fact: string): string {
  if (
    (after && !/^[a-f0-9]{64}$/.test(after)) ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > REPLICA_RESOURCE_PAGE_LIMIT
  )
    throw new Error("RESOURCE_INVALID: 资源同步分页超过预算");
  return `WITH candidates AS MATERIALIZED(
    SELECT id,COALESCE(length(CAST(manifest AS BLOB)),0)+256 AS bytes FROM resource_blobs
    WHERE id>'${after}' AND (${fact}) ORDER BY id LIMIT ${limit}
  ),bounded AS(SELECT id,SUM(bytes)OVER(ORDER BY id)AS bytes FROM candidates)
  SELECT id,manifest FROM resource_blobs WHERE id IN(
    SELECT id FROM bounded WHERE bytes<=${4 * 1024 * 1024} OR id=(SELECT MIN(id)FROM candidates)
  )ORDER BY id`;
}

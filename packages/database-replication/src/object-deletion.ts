export interface ReplicaDeletedObjects {
  readonly deleted: readonly string[];
}

export function replicaDeletionNames(input: readonly string[]): string[] {
  if (
    !Array.isArray(input) ||
    input.length > 256 ||
    input.some(
      name => typeof name !== "string" || !name || name.length > 4096 || name.includes("\0")
    ) ||
    new Set(input).size !== input.length
  )
    throw new Error("REPLICA_DELETE_INVALID: 删除对象清单无效");
  return [...input];
}

export function readReplicaDeletedObjects(
  input: unknown,
  requested: readonly string[]
): ReplicaDeletedObjects {
  if (!input || typeof input !== "object" || !Array.isArray(Reflect.get(input, "deleted")))
    throw new Error("REPLICA_DELETE_INVALID: 删除回执无效");
  const deleted = replicaDeletionNames(Reflect.get(input, "deleted") as string[]);
  const allowed = new Set(requested);
  if (deleted.some(name => !allowed.has(name)))
    throw new Error("REPLICA_DELETE_INVALID: 删除回执越出请求范围");
  return { deleted };
}

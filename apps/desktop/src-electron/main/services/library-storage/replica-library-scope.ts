import fs from "node:fs/promises";
import path from "node:path";
import { acquireDatabaseSyncLock, assertDatabaseSyncLockOwned } from "@tau/db-schema/sync";

const operations = new Set<string>();

export async function withDesktopReplicaCandidate<T>(
  profile: string,
  id: string,
  apply: (check: () => void) => Promise<T>
): Promise<T> {
  if (!path.isAbsolute(profile) || !/^[A-Za-z\d_-]{1,128}$/.test(id))
    throw new Error("REPLICA_CANDIDATE_INVALID: 候选作用域无效");
  const parent = path.resolve(profile, "replica-candidates");
  const key = path.join(parent, id);
  if (operations.has(key)) throw new Error("REPLICA_CANDIDATE_BUSY: 原候选仍在处理");
  operations.add(key);
  let release: (() => void) | undefined;
  try {
    await fs.mkdir(parent, { mode: 0o700 }).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    });
    if (!(await fs.lstat(parent)).isDirectory())
      throw new Error("REPLICA_CANDIDATE_INVALID: 候选目录不能是链接或其他文件");
    release = acquireDatabaseSyncLock(key);
    return await apply(() => assertDatabaseSyncLockOwned(key));
  } finally {
    try {
      release?.();
    } finally {
      operations.delete(key);
    }
  }
}

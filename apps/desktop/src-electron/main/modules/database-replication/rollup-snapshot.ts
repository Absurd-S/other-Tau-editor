import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReplicaStore, type ReplicaStoreOptions } from "@tau/database-replication/store";
import type { ReplicaRollupSnapshot } from "@tau/database-replication/rollup-maintenance";
import type { TablePolicy } from "@tau/db-schema/replication";

/** 文件备份保留原连接；快照准备失败只清理本次所属的临时目录。 */
export async function openDesktopReplicaRollupSnapshot(
  source: ReplicaStore,
  policies: Readonly<Record<string, TablePolicy>>,
  options: ReplicaStoreOptions,
  check: () => void
): Promise<ReplicaRollupSnapshot> {
  check();
  const directory = await mkdtemp(join(tmpdir(), "tau-replica-rollup-"));
  let driver: ReturnType<typeof source.driver.fork> | undefined;
  let candidate: ReplicaStore | undefined;
  try {
    check();
    const stamp = source.driver.stamp(),
      file = join(directory, "snapshot.db");
    await source.driver.db.backup(file);
    check();
    if (source.driver.stamp() !== stamp)
      throw new Error("REPLICA_ROLLUP_SOURCE_CHANGED: 原库已变化，保留输入并延后整理");
    driver = source.driver.fork(file);
    candidate = await ReplicaStore.open(
      driver,
      source.configuration,
      policies,
      undefined,
      source.limits,
      source.codecs,
      {
        ...options,
        initialization: "resume",
        diagnosticRole: "candidate",
        previousProfiles: source.previousProfiles,
        resolvePreviousProfiles: undefined,
      }
    );
    check();
    const store = candidate;
    let closed = false;
    return {
      store,
      close: async () => {
        if (closed) return;
        closed = true;
        try {
          store.close();
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
      },
    };
  } catch (error) {
    try {
      if (candidate) candidate.close();
      else if (driver?.db.open) driver.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
    throw error;
  }
}

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReplicaStore, type ReplicaStoreOptions } from "@tau/database-replication/store";
import type { ReplicaRollupSnapshot } from "@tau/database-replication/rollup-maintenance";
import type { TablePolicy } from "@tau/db-schema/replication";

/** 按页备份，期间的任何并发提交都会使本次副本失效。 */
export async function backupDesktopRollup(source: Pick<ReplicaStore, "driver">, check: () => void) {
  check();
  const directory = await mkdtemp(join(tmpdir(), "tau-replica-rollup-"));
  const close = () => rm(directory, { recursive: true, force: true });
  try {
    check();
    const stamp = source.driver.stamp(),
      file = join(directory, "snapshot.db");
    await source.driver.db.backup(file, {
      progress() {
        check();
        return 64;
      },
    });
    check();
    if (source.driver.stamp() !== stamp)
      throw new Error("REPLICA_ROLLUP_SOURCE_CHANGED: 原库已变化，保留输入并延后整理");
    return { file, close };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function openDesktopReplicaRollupSnapshot(
  source: ReplicaStore,
  policies: Readonly<Record<string, TablePolicy>>,
  options: ReplicaStoreOptions,
  check: () => void
): Promise<ReplicaRollupSnapshot> {
  const { file, close } = await backupDesktopRollup(source, check);
  let driver: ReturnType<typeof source.driver.fork> | undefined;
  let candidate: ReplicaStore | undefined;
  try {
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
          await close();
        }
      },
    };
  } catch (error) {
    try {
      if (candidate) candidate.close();
      else if (driver?.db.open) driver.close();
    } finally {
      await close();
    }
    throw error;
  }
}

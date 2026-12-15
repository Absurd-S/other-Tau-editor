import { rm, stat } from "node:fs/promises";
import { mainReplicaMaterial } from "@tau/database-replication/main/registration";
import type { ReplicaStore, ReplicaStoreOptions } from "@tau/database-replication/store";
import { REPLICA_METADATA } from "@tau/db-schema/replication";
import type { ReplicaDriver } from "./driver";
import { runActivationWorker, type ActivationJob } from "./activation-worker";
import { PlanningMirror } from "./background-plan";
import { backupDesktopRollup } from "./rollup-snapshot";

type Baseline = NonNullable<ReplicaStoreOptions["preparedBaseline"]>;

/** 候选只提供复制元数据。用户行始终留在原连接，投影由同一安装事务重算。 */
export function installDesktopBaseline(
  driver: ReplicaDriver,
  file: string,
  stamp: string,
  check: () => void,
  commit: () => void
) {
  const db = driver.db;
  check();
  db.prepare("ATTACH DATABASE ? AS activation_candidate").run(file);
  try {
    db.transaction(() => {
      check();
      if (driver.stamp() !== stamp || mainReplicaMaterial(db))
        throw new Error("REPLICA_PLAN_STALE: 准备期间资料库已变化，本机修改已保留，请重新启用");
      // 先安装父行，保留 SQLite 即时外键检查。
      db.exec("INSERT INTO main.replica_rows SELECT * FROM activation_candidate.replica_rows");
      for (const table of REPLICA_METADATA) {
        if (table === "replica_rows" || table === "replica_install_context") continue;
        check();
        db.exec(`INSERT INTO main."${table}" SELECT * FROM activation_candidate."${table}"`);
      }
      commit();
      check();
    }).immediate();
  } finally {
    db.exec("DETACH DATABASE activation_candidate");
  }
}

export async function prepareDesktopBaseline(
  driver: ReplicaDriver,
  job: Omit<Extract<ActivationJob, { kind: "baseline" }>, "file" | "mirrorFile" | "target">,
  check: () => void,
  installing: () => void,
  signal: AbortSignal,
  options: ReplicaStoreOptions
): Promise<
  Baseline | { verifiedBaseline: NonNullable<Parameters<ReplicaStore["prepareOpening"]>[2]> }
> {
  const stamp = driver.stamp();
  const file = driver.db.name;
  const identity = options.backgroundVerification ? await stat(file, { bigint: true }) : undefined;
  const scope = options.verificationScope?.();
  const zone = new Date().getTimezoneOffset();
  const snapshot = await backupDesktopRollup({ driver }, () => {
    check();
    if (driver.stamp() !== stamp)
      throw new Error("REPLICA_PLAN_STALE: 准备期间资料库已变化，本机修改已保留，请重新启用");
  });
  if (identity) {
    let installedStamp: string | undefined;
    const target = { file, device: identity.dev, inode: identity.ino };
    try {
      await runActivationWorker(
        { ...job, file: snapshot.file, target },
        signal,
        options.onBootstrapProgress,
        options.diagnostics,
        undefined,
        {
          installBaseline(step) {
            check();
            if (step === "before") installing();
            if (
              driver.db.inTransaction ||
              driver.db
                .prepare(`SELECT 1 FROM temp.sqlite_schema t JOIN main.sqlite_schema m
                  ON t.name=m.name COLLATE NOCASE WHERE t.type IN ('table','view') LIMIT 1`)
                .get()
            )
              throw new Error("REPLICA_PLAN_INVALID");
            if (step === "before") {
              if (driver.stamp() !== stamp) throw new Error("REPLICA_PLAN_STALE");
            } else installedStamp = driver.stamp();
          },
        }
      );
      check();
      const current = await stat(file, { bigint: true });
      if (current.dev !== identity.dev || current.ino !== identity.ino)
        throw new Error("REPLICA_PLAN_STALE");
      return {
        verifiedBaseline(source) {
          const verified =
            source.db === driver.db &&
            source.stamp() === installedStamp &&
            scope !== undefined &&
            scope === options.verificationScope?.() &&
            zone === new Date().getTimezoneOffset();
          installedStamp = undefined;
          return verified ? "baseline" : false;
        },
      };
    } finally {
      await snapshot.close();
    }
  }
  const mirrorFile = snapshot.file + ".facts";
  try {
    const result = await runActivationWorker(
      { ...job, file: snapshot.file, mirrorFile },
      signal,
      options.onBootstrapProgress,
      options.diagnostics
    );
    check();
    if (!result) throw new Error("REPLICA_PLAN_INVALID");
    return {
      result,
      scope,
      zone,
      mirror: new PlanningMirror(mirrorFile, snapshot.close),
      install(commit) {
        installing();
        installDesktopBaseline(driver, snapshot.file, stamp, check, commit);
        void rm(snapshot.file).catch(() => undefined);
      },
    };
  } catch (error) {
    await snapshot.close();
    throw error;
  }
}

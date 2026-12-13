import { statfsSync } from "node:fs";
import { parentPort, workerData } from "node:worker_threads";
import Database from "better-sqlite3";
import { compactLocalReplica } from "@tau/database-replication/local-compaction";
import type { ReplicaConfiguration } from "@tau/database-replication/store";

const { file, configuration, cancel } = workerData as {
  file: string;
  configuration: ReplicaConfiguration;
  cancel: Int32Array;
};
const db = new Database(file, { fileMustExist: true, timeout: 0 });
db.exec("PRAGMA foreign_keys=ON");
parentPort!.on(
  "message",
  ({ idle, epoch, allowRebuild }: { idle: boolean; epoch: number; allowRebuild: boolean }) => {
    try {
      const cancelled = () => Atomics.load(cancel, 0) !== epoch;
      if (
        cancelled() ||
        !db
          .prepare(
            "SELECT 1 FROM replica_state WHERE id='main' AND source_id=? AND epoch=? AND actor_id=?"
          )
          .get(configuration.source, configuration.epoch, configuration.actor)
      ) {
        parentPort!.postMessage("defer");
        return;
      }
      parentPort!.postMessage(
        compactLocalReplica(db, idle, cancelled, required => {
          if (!allowRebuild) return false;
          const stat = statfsSync(file);
          return stat.bavail * stat.bsize >= required + 64 * 1024 * 1024;
        })
      );
    } catch (error) {
      if (
        Atomics.load(cancel, 0) !== epoch ||
        (error instanceof Error &&
          "code" in error &&
          /^SQLITE_(BUSY|LOCKED)/.test(String(error.code)))
      )
        parentPort!.postMessage("defer");
      else throw error;
    }
  }
);
parentPort!.on("close", () => db.close());

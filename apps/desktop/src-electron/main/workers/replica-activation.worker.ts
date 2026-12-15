import { memorySample } from "../services/replica-memory";
import { runReplicaUpgrade } from "../modules/database-replication/upgrade";
import { ensureMainSchema, assertCurrentMainSchema } from "../modules/main-schema";
import { sqliteVecExtensionPath } from "../utils/sqlite-vec-path";
import { activationFailure } from "../modules/database-replication/activation-failure";
import { parentPort, workerData } from "node:worker_threads";
import Database from "better-sqlite3";
import { mainReplicaBootstrapPreparation } from "@tau/database-replication/main/preparation";
import {
  mainReplicaSource,
  mainReplicaMaterial,
} from "@tau/database-replication/main/registration";
import { ReplicaDiagnostics } from "@tau/database-replication/diagnostics";
import { ReplicaStore } from "@tau/database-replication/store";
import { throttleReplicaProgress } from "@tau/database-replication/progress";
import { desktopReplicaCodecs } from "../modules/database-replication/codecs";
import { ReplicaDriver } from "../modules/database-replication/driver";
import { desktopMainReplicaStoreOptions } from "../modules/database-replication/main-storage";
import type {
  ActivationJob,
  ActivationMessage,
} from "../modules/database-replication/activation-worker";

const { job, cancel } = workerData as { job: ActivationJob; cancel: Int32Array };
const send = (message: ActivationMessage) => parentPort?.postMessage(message);
const check = () => {
  if (Atomics.load(cancel, 0))
    throw new Error(
      job.kind === "plan" ? "REPLICA_PLAN_CANCELLED" : "REPLICA_ACTIVATION_CANCELLED"
    );
};
async function run() {
  check();
  const db = new Database(job.file, { fileMustExist: true, readonly: job.kind === "verify" });
  try {
    if (job.kind === "upgrade") {
      db.loadExtension(sqliteVecExtensionPath());
      await runReplicaUpgrade(db, job, {
        check,
        confirm: async step => {
          const port = parentPort;
          if (!port) throw new Error("REPLICA_ACTIVATION_WORKER_CLOSED");
          await new Promise<void>(resolve => {
            port.once("message", () => resolve());
            send({ confirm: step });
          });
          check();
        },
        migrate: ensureMainSchema,
        assertSchema: () => assertCurrentMainSchema(db),
        progress: progress => send({ progress }),
        diagnostic: diagnostic => send({ diagnostic }),
      });
      return;
    }
    if (job.kind === "verify") {
      if (db.pragma("quick_check", { simple: true }) !== "ok")
        throw new Error("REPLICA_BACKUP_FAILED");
      return;
    }
    if (job.kind === "prepare") {
      if (
        mainReplicaSource(db) !== job.source ||
        mainReplicaMaterial(db) ||
        db.pragma("schema_version", { simple: true }) !== job.schemaVersion
      )
        throw new Error("REPLICA_PROFILE_CHANGED");
      const driver = new ReplicaDriver({}, db);
      const version = db.pragma("data_version", { simple: true });
      try {
        const current = () => {
          check();
          if (db.pragma("data_version", { simple: true }) !== version)
            throw new Error("REPLICA_PLAN_STALE: 整理期间资料库已变化，本机修改已保留，请重新启用");
          if (Number(db.pragma("schema_version", { simple: true })) !== job.schemaVersion)
            throw new Error("REPLICA_PROFILE_CHANGED");
        };
        await mainReplicaBootstrapPreparation(job.source, job.policies)?.run(
          db,
          current,
          driver,
          desktopReplicaCodecs
        );
      } finally {
        driver.stop();
      }
      return;
    }
    if (mainReplicaSource(db) !== job.configuration.source)
      throw new Error("REPLICA_PROFILE_CHANGED");
    const report = throttleReplicaProgress(progress => send({ progress }));
    const store = await ReplicaStore.open(
      new ReplicaDriver({}, db),
      job.configuration,
      job.policies,
      undefined,
      undefined,
      desktopReplicaCodecs,
      {
        ...desktopMainReplicaStoreOptions(job.policies),
        initialization: job.kind === "plan" ? "resume" : "create",
        diagnostics: new ReplicaDiagnostics(job.configuration, diagnostic => send({ diagnostic })),
        diagnosticRole: "candidate",
        resolvePreviousProfiles: async (_, profile) => {
          check();
          if (profile.hash !== job.profileHash) throw new Error("REPLICA_PROFILE_CHANGED");
          return job.previousProfiles;
        },
        onBootstrapProgress: progress => {
          check();
          report(progress);
        },
      }
    );
    try {
      const result = await store.planSnapshot(
        job.kind === "plan" && job.verified,
        check,
        async mirror => {
          send({ memory: memorySample("activation", "mirror-ready") });
          await mirror.db.backup(job.mirrorFile);
        },
        progress => {
          check();
          report(progress);
        }
      );
      check();
      send({ result });
    } finally {
      store.close({ keepDatabase: true });
    }
  } finally {
    send({ memory: memorySample("activation", job.kind) });
    db.close();
  }
}
void run().then(
  () => send({ done: true }),
  error =>
    send({
      error: error instanceof Error ? error.message : String(error),
      causes: activationFailure(error),
    })
);

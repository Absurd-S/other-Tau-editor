import { memorySample } from "../services/replica-memory";
import { parentPort, workerData } from "node:worker_threads";
import Database from "better-sqlite3";
import { ReplicaDiagnostics } from "@tau/database-replication/diagnostics";
import { ReplicaPlanningInputStale, ReplicaStore } from "@tau/database-replication/store";
import { desktopReplicaCodecs } from "../modules/database-replication/codecs";
import { openPlanningSnapshot, ReplicaDriver } from "../modules/database-replication/driver";
import { desktopMainReplicaStoreOptions } from "../modules/database-replication/main-storage";
import type {
  PlanningReader,
  PlanningReply,
  PlanningRequest,
} from "../modules/database-replication/incremental-plan";

const job: PlanningReader = workerData;
const send = (reply: PlanningReply) => parentPort?.postMessage(reply);
const fail = (error: unknown) =>
  send({ error: error instanceof Error ? error.message : "REPLICA_PLAN_INVALID" });
async function run() {
  const db = new Database(job.file, { fileMustExist: true, readonly: true });
  const diagnostics = new ReplicaDiagnostics(job.configuration, diagnostic => send({ diagnostic }));
  const options = {
    ...desktopMainReplicaStoreOptions(job.policies),
    initialization: "resume" as const,
    diagnosticRole: "candidate" as const,
    diagnostics,
    previousProfiles: job.previousProfiles,
  };
  const store = await ReplicaStore.open(
    new ReplicaDriver({}, db),
    job.configuration,
    job.policies,
    undefined,
    undefined,
    desktopReplicaCodecs,
    options
  );
  if (store.profile.hash !== job.profileHash) throw new Error("REPLICA_PROFILE_CHANGED");
  let lastSample = 0;
  parentPort?.on("message", ({ input, changes, round }: PlanningRequest) => {
    const started = performance.now();
    const sample = (stage: string) => {
      if (lastSample && performance.now() - lastSample < 5000 && performance.now() - started < 500)
        return;
      lastSample = performance.now();
      send({ memory: memorySample("incremental", stage) });
    };
    try {
      diagnostics.setRound(round);
      if ("batch" in input) {
        const copy = openPlanningSnapshot(db);
        try {
          const driver = new ReplicaDriver({}, copy);
          copy.exec(
            "PRAGMA journal_mode=MEMORY; PRAGMA cache_spill=OFF; PRAGMA temp_store=MEMORY; BEGIN"
          );
          const result = store.planBatch(
            driver,
            input.revision,
            input.batch,
            options,
            desktopReplicaCodecs
          );
          sample("batch");
          copy.exec("ROLLBACK");
          send({ result });
        } finally {
          copy.close();
        }
      } else {
        const result = store.planReadOnly(input, changes);
        sample(input.warm ? "warm" : "reconcile");
        send({ result });
      }
    } catch (error) {
      if (!("batch" in input) && error instanceof ReplicaPlanningInputStale)
        send({ unconsumed: true });
      else fail(error);
    }
  });
}
void run().catch(fail);

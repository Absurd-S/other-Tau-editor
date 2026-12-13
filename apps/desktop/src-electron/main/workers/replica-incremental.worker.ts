import { parentPort, workerData } from "node:worker_threads";
import Database from "better-sqlite3";
import { ReplicaDiagnostics } from "@tau/database-replication/diagnostics";
import { ReplicaStore } from "@tau/database-replication/store";
import { desktopReplicaCodecs } from "../modules/database-replication/codecs";
import { ReplicaDriver } from "../modules/database-replication/driver";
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
  const store = await ReplicaStore.open(
    new ReplicaDriver({}, db),
    job.configuration,
    job.policies,
    undefined,
    undefined,
    desktopReplicaCodecs,
    {
      ...desktopMainReplicaStoreOptions(job.policies),
      initialization: "resume",
      diagnosticRole: "candidate",
      diagnostics,
      previousProfiles: job.previousProfiles,
    }
  );
  if (store.profile.hash !== job.profileHash) throw new Error("REPLICA_PROFILE_CHANGED");
  parentPort?.on("message", ({ input, changes, round }: PlanningRequest) => {
    try {
      diagnostics.setRound(round);
      send({ result: store.planReadOnly(input, changes) });
    } catch (error) {
      fail(error);
    }
  });
}
void run().catch(fail);

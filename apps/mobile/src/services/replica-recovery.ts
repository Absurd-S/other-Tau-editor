import { invoke } from "@tauri-apps/api/core";
import { requireCurrentReplicaRegistration } from "@tau/database-replication/registration";
import type { NativeRegistrationObservation } from "./replica-registration";
import { mobileReplicaRegistrations } from "./replica-registration-storage";
import { activeDatabase, replaceLocalLibrary } from "./database-runtime";
import { trackLibraryRequest } from "./ipc-requests";

async function recoveryScope(database: string) {
  const result = await trackLibraryRequest(
    invoke<{ database: string; observation: NativeRegistrationObservation }>("replica_upgrade", {
      payload: { command: "observe" },
    }),
    "replica_upgrade"
  );
  const { generation, sourceId, state, capture } = result.observation;
  const registration = sourceId
    ? await mobileReplicaRegistrations.read({ sourceId, generation })
    : await mobileReplicaRegistrations.readGeneration(generation);
  if (
    result.database !== database ||
    !registration ||
    !capture ||
    !state ||
    capture.sourceId !== registration.sourceId ||
    capture.generation !== generation ||
    capture.actor !== registration.actor ||
    capture.epoch !== registration.epoch ||
    state.profileHash !== capture.profileHash
  )
    throw new Error("REPLICA_IDENTITY_CHANGED");
  const check = async () => {
    const saved = await requireCurrentReplicaRegistration(mobileReplicaRegistrations, registration);
    if (saved.intentId !== registration.intentId) throw new Error("REPLICA_PLAN_STALE");
  };
  return { scope: { database, configuration: capture }, registration, check };
}

export async function previewRecovery(database: string) {
  const { scope, registration, check } = await recoveryScope(database);
  const { previewMobileRepairWorker } = await import("./replica-worker/endpoint");
  const { affected, token } = await previewMobileRepairWorker(
    { scope, anchor: registration },
    () => undefined
  );
  await check();
  return {
    affected,
    apply: () =>
      replaceLocalLibrary(activeDatabase(), async () => {
        await check();
        await invoke("startup_recovery", {
          payload: { command: "repair", scope, token },
        });
      }),
  };
}

export async function copyRecoveryLibrary(database: string, name: string) {
  const { scope, check } = await recoveryScope(database);
  return replaceLocalLibrary(activeDatabase(), async () => {
    await check();
    return invoke<string>("startup_recovery", { payload: { command: "copy", scope, name } });
  });
}

export async function prepareRecoveryPairing(database: string) {
  const { scope, registration, check } = await recoveryScope(database);
  await trackLibraryRequest(
    invoke("startup_recovery", { payload: { command: "protect", scope } }),
    "startup_recovery"
  );
  await check();
  return { database, registration, check };
}
export type RecoveryPairing = Awaited<ReturnType<typeof prepareRecoveryPairing>>;

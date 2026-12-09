import { invoke } from "@tauri-apps/api/core";
import { resolveReplicationCatalog } from "@tau/database-replication/catalog";
import {
  requireCurrentReplicaRegistration,
  type ReplicaRegistrations,
} from "@tau/database-replication/registration";
import { mobileReplicaRegistrations } from "./replica-registration-storage";
import type { NativeRegistrationObservation } from "./replica-registration";
import type { ReplicaInvoke } from "./replica-capture";
import { upgradeMobileReplicaWorker } from "./replica-worker/endpoint";
import { trackLibraryRequest } from "./ipc-requests";
import type { TableDefinition, TablePolicy } from "@tau/db-schema/replication";
import { confirmMobileReplicaActor } from "./replica-actor-replacement";

/** 启动升级只准备本机材料；网络仍由普通宿主按原启停意图恢复。 */
export async function prepareActiveMobileReplicaUpgrade(
  input: {
    transport?: ReplicaInvoke;
    registrations?: ReplicaRegistrations;
    policies?: (catalog: readonly TableDefinition[]) => Readonly<Record<string, TablePolicy>>;
  } = {}
): Promise<void> {
  const transport = input.transport ?? invoke;
  const registrations = input.registrations ?? mobileReplicaRegistrations;
  const { database, observation } = await trackLibraryRequest(
    transport<{ database: string; observation: NativeRegistrationObservation }>("replica_upgrade", {
      payload: { command: "observe" },
    }),
    "replica_upgrade"
  );
  const capture = observation.capture;
  await confirmMobileReplicaActor({
    database,
    observation,
    registrations,
    transport,
    check: () => undefined,
  });
  const registration = observation.sourceId
    ? await registrations.read({
        sourceId: observation.sourceId,
        generation: observation.generation,
      })
    : await registrations.readGeneration(observation.generation);
  if (
    !registration ||
    !capture ||
    !observation.state ||
    capture.sourceId !== registration.sourceId ||
    capture.generation !== registration.generation ||
    capture.actor !== registration.actor ||
    capture.epoch !== registration.epoch ||
    observation.state.profileHash !== capture.profileHash
  )
    throw new Error("REPLICA_REGISTRATION_MIGRATION_REQUIRED: 旧资料库与原登记不符，原材料保留");
  await requireCurrentReplicaRegistration(registrations, registration);
  const result = await trackLibraryRequest(
    transport<{ resumed: boolean }>("replica_upgrade", {
      payload: { command: "resume", scope: { database, configuration: capture } },
    }),
    "replica_upgrade"
  );
  if (typeof result?.resumed !== "boolean")
    throw new Error("REPLICA_REPLY_INVALID: 升级续接回执无效，原材料保留");
  if (!result.resumed)
    await upgradeMobileReplicaWorker(
      { database, configuration: capture },
      registration,
      () => undefined,
      transport,
      input.policies?.(resolveReplicationCatalog(observation.catalog))
    );
  await requireCurrentReplicaRegistration(registrations, registration);
}

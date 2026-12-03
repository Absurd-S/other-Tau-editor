import { invoke } from "@tauri-apps/api/core";
import {
  resolveReplicationCatalog,
  type ReplicationCatalogTable,
} from "@tau/database-replication/catalog";
import {
  assertObservedMainReplicaRegistration,
  inspectMainReplicaRegistrationObservation,
  type MainReplicaRegistrationObservation,
} from "@tau/database-replication/main/registration";
import { mainReplicaCaptureTables } from "@tau/database-replication/main/storage";
import {
  requireCurrentReplicaRegistration,
  type ReplicaRegistration,
  type ReplicaRegistrations,
} from "@tau/database-replication/registration";
import type { TableDefinition, TablePolicy } from "@tau/db-schema/replication";
import type { CapturedSourceConfiguration } from "@tau/database-replication/captured-source";
import { trackLibraryRequest } from "./ipc-requests";
import { assertContentWriteContext, type ContentWriteContext } from "./content-write-context";
import type { ReplicaInvoke } from "./replica-capture";
import { MobileReplicaHost, type MobileReplicaRegistration } from "./replica-host";

type NativeRegistrationObservation = Omit<MainReplicaRegistrationObservation, "catalog"> & {
  readonly catalog: readonly ReplicationCatalogTable[];
  readonly capture?: CapturedSourceConfiguration;
};

export async function restoreMobileReplicaRegistration(input: {
  readonly context: ContentWriteContext;
  readonly registrations: ReplicaRegistrations;
  readonly provider: (
    registration: ReplicaRegistration,
    signal: AbortSignal
  ) => ReturnType<MobileReplicaRegistration["provider"]>;
  readonly check: () => void;
  readonly transport?: ReplicaInvoke;
  readonly policies?: (
    catalog: readonly TableDefinition[]
  ) => Readonly<Record<string, TablePolicy>>;
}): Promise<MobileReplicaHost | undefined> {
  const check = () => {
    input.check();
    assertContentWriteContext(input.context);
  };
  const observe = async () => {
    check();
    const observation = await trackLibraryRequest(
      (input.transport ?? invoke)<NativeRegistrationObservation>("replica_registration_observe", {
        payload: { database: input.context.database, generation: input.context.generation },
      }),
      "replica_registration_observe"
    );
    check();
    if (observation.generation !== input.context.generation)
      throw new Error("DATABASE_REPLACED: 同步登记观察已失效");
    return { ...observation, catalog: resolveReplicationCatalog(observation.catalog) };
  };
  const observation = await observe();
  const inspected = await inspectMainReplicaRegistrationObservation(
    observation,
    input.registrations,
    input.policies
  );
  check();
  if (!inspected) return;
  let registration = inspected.registration;
  const captured = observation.capture;
  if (
    captured &&
    (captured.sourceId !== registration.sourceId ||
      captured.generation !== registration.generation ||
      captured.epoch !== registration.epoch ||
      captured.actor !== registration.actor ||
      captured.profileHash !== registration.profileHash)
  )
    throw new Error("REPLICA_REGISTRATION_MIGRATION_REQUIRED: 原捕获配置身份不匹配，原材料保留");
  const current = async () => {
    check();
    const saved = await requireCurrentReplicaRegistration(input.registrations, registration);
    check();
    registration = saved;
    return saved;
  };
  return new MobileReplicaHost(
    {
      scope: {
        database: input.context.database,
        configuration: {
          sourceId: registration.sourceId,
          generation: registration.generation,
          epoch: registration.epoch,
          actor: registration.actor,
          profileHash: registration.profileHash,
          tables: [
            ...new Set([
              ...mainReplicaCaptureTables(inspected.policies),
              ...(captured?.tables ?? []),
            ]),
          ].sort(),
        },
      },
      options: {
        policies: inspected.policies,
        ...(!inspected.initialized
          ? registration.initialization === "join"
            ? { bootstrap: "join" as const, schemaRevision: registration.schemaRevision }
            : { bootstrap: "create" as const }
          : {}),
      },
      schemaRevision: registration.schemaRevision,
      enabled: async () => (await current()).enabled,
      async ready() {
        if (!assertObservedMainReplicaRegistration(await observe(), registration))
          throw new Error("REPLICA_REGISTRATION_MIGRATION_REQUIRED: 登记基线未就绪，禁止发布");
        registration = await input.registrations.update(await current(), { phase: "active" });
        check();
      },
      async provider(signal) {
        const saved = await current();
        signal.throwIfAborted();
        if (!saved.enabled) throw new Error("REPLICA_REGISTRATION_PAUSED: 同步已暂停");
        return input.provider(saved, signal);
      },
    },
    check,
    input.transport
  );
}

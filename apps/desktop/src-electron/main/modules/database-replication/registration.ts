import type Database from "better-sqlite3";
import type {
  ReplicaRegistration,
  ReplicaRegistrations,
} from "@tau/database-replication/registration";
import {
  assertMainReplicaRegistration,
  inspectMainReplicaRegistration,
} from "@tau/database-replication/main/registration";
import type { DesktopReplicaHost, DesktopReplicaRegistration } from "./host";

export async function restoreDesktopReplicaRegistration(input: {
  readonly name: string;
  readonly database: Database.Database;
  readonly generation: string;
  readonly registrations: ReplicaRegistrations;
  readonly host: DesktopReplicaHost;
  readonly provider: (
    registration: ReplicaRegistration,
    signal: AbortSignal
  ) => ReturnType<DesktopReplicaRegistration["provider"]>;
  readonly resourceDirectory: string;
  readonly assertCurrentSchema: () => void;
  readonly policies?: DesktopReplicaRegistration["policies"];
}): Promise<boolean> {
  const inspected = await inspectMainReplicaRegistration(
    input.database,
    input.generation,
    input.registrations,
    input.policies
  );
  if (!inspected) return false;
  input.assertCurrentSchema();
  let registration = inspected.registration;
  const current = async () => {
    const saved = await input.registrations.read(registration);
    if (
      !saved ||
      saved.actor !== registration.actor ||
      saved.epoch !== registration.epoch ||
      saved.profileHash !== registration.profileHash ||
      saved.schemaRevision !== registration.schemaRevision ||
      saved.providerId !== registration.providerId ||
      saved.initialization !== registration.initialization
    )
      throw new Error("REPLICA_REGISTRATION_MIGRATION_REQUIRED: 本机登记已变化，原材料保留");
    registration = saved;
    return saved;
  };
  if (!inspected.initialized && registration.initialization === "join" && !registration.enabled)
    throw new Error("REPLICA_REGISTRATION_PAUSED: 首次加入已暂停，原资料与登记保留");
  input.host.register(input.name, {
    configuration: {
      source: registration.sourceId,
      epoch: registration.epoch,
      actor: registration.actor,
    },
    schemaRevision: registration.schemaRevision,
    join: registration.initialization === "join",
    policies: () => inspected.policies,
    resourceDirectory: input.resourceDirectory,
    storeOptions: { initialization: inspected.initialized ? "resume" : "create" },
    validateConnection: database => {
      assertMainReplicaRegistration(database, registration);
    },
    async ready() {
      if (!assertMainReplicaRegistration(input.database, registration))
        throw new Error("REPLICA_REGISTRATION_MIGRATION_REQUIRED: 登记基线未就绪，禁止发布");
      registration = await input.registrations.update(registration, { phase: "active" });
    },
    enabled: async () => (await current()).enabled,
    async provider(signal) {
      const saved = await current();
      signal.throwIfAborted();
      if (!saved.enabled) throw new Error("REPLICA_REGISTRATION_PAUSED: 同步已暂停");
      return input.provider(saved, signal);
    },
  });
  return true;
}

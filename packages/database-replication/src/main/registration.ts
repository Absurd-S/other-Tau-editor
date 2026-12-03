import type Database from "better-sqlite3";
import SCHEMA_REVISION from "@tau/db-schema/schema/main-version.json";
import { requireMainReplicationPolicies } from "@tau/db-schema/main-replication";
import {
  compileReplicationProfile,
  replicaMetadataPolicies,
  REPLICA_METADATA,
  type TableDefinition,
  type TablePolicy,
} from "@tau/db-schema/replication";
import { quoteIdentifier, readReplicationCatalog } from "../catalog";
import { createHash } from "../crypto";
import type {
  ReplicaRegistration,
  ReplicaRegistrationLibrary,
  ReplicaRegistrations,
} from "../registration";

const migration = () =>
  new Error("REPLICA_REGISTRATION_MIGRATION_REQUIRED: 实际库与本机登记不匹配，原材料保留");
export function mainReplicaMaterial(database: Database.Database): boolean {
  const tables = new Set(
    (
      database.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all() as {
        name: string;
      }[]
    ).map(row => row.name)
  );
  return REPLICA_METADATA.some(
    name =>
      tables.has(name) &&
      Boolean(
        database
          .prepare(
            `SELECT 1 FROM ${quoteIdentifier(name)}${name === "replica_install_context" ? " WHERE id<>'main' OR active<>0" : ""} LIMIT 1`
          )
          .get()
      )
  );
}
export function mainReplicaSource(database: Database.Database): string | undefined {
  if (
    !database
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='library_identity'")
      .get()
  )
    return;
  return database
    .prepare<[], { source_id: string }>("SELECT source_id FROM library_identity WHERE id=1")
    .get()?.source_id;
}
export interface MainReplicaRegistration {
  readonly registration: ReplicaRegistration;
  readonly library: ReplicaRegistrationLibrary;
  readonly policies: Readonly<Record<string, TablePolicy>>;
  readonly initialized: boolean;
}
export interface MainReplicaRegistrationObservation {
  readonly sourceId?: string;
  readonly generation: string;
  readonly schemaRevision?: number;
  readonly hasReplicaMaterial: boolean;
  readonly catalog: readonly TableDefinition[];
  readonly state?: { sourceId: string; epoch: string; actor: string; profileHash: string };
}

export function assertObservedMainReplicaRegistration(
  observation: Pick<
    MainReplicaRegistrationObservation,
    "sourceId" | "generation" | "state" | "hasReplicaMaterial"
  >,
  registration: ReplicaRegistration
): boolean {
  if (
    observation.sourceId !== registration.sourceId ||
    observation.generation !== registration.generation
  )
    throw migration();
  const state = observation.state;
  if (state) {
    if (
      state.sourceId !== registration.sourceId ||
      state.epoch !== registration.epoch ||
      state.actor !== registration.actor ||
      state.profileHash !== registration.profileHash
    )
      throw migration();
    return true;
  }
  if (registration.phase === "active" || observation.hasReplicaMaterial) throw migration();
  return false;
}

function mainReplicaState(database: Database.Database) {
  if (
    !database
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='replica_state'")
      .get()
  )
    return;
  return database
    .prepare(
      "SELECT source_id AS sourceId,epoch,actor_id AS actor,profile_hash AS profileHash FROM replica_state WHERE id='main'"
    )
    .get() as MainReplicaRegistrationObservation["state"];
}

export function assertMainReplicaRegistration(
  database: Database.Database,
  registration: ReplicaRegistration
): boolean {
  return assertObservedMainReplicaRegistration(
    {
      sourceId: mainReplicaSource(database),
      generation: registration.generation,
      state: mainReplicaState(database),
      hasReplicaMaterial: mainReplicaMaterial(database),
    },
    registration
  );
}

export async function inspectMainReplicaRegistrationObservation(
  observation: MainReplicaRegistrationObservation,
  registrations: ReplicaRegistrations,
  selectPolicies: (
    catalog: readonly TableDefinition[]
  ) => Readonly<Record<string, TablePolicy>> = requireMainReplicationPolicies
): Promise<MainReplicaRegistration | undefined> {
  const { sourceId, generation, hasReplicaMaterial, catalog } = observation;
  if (!sourceId) {
    if (hasReplicaMaterial) throw migration();
    return;
  }
  const registration = await registrations.read({ sourceId, generation });
  if (!registration) {
    if (hasReplicaMaterial) throw migration();
    return;
  }
  if (
    registration.schemaRevision !== SCHEMA_REVISION ||
    (observation.schemaRevision !== undefined && observation.schemaRevision !== SCHEMA_REVISION)
  )
    throw migration();
  const policies = selectPolicies(catalog);
  const profile = await compileReplicationProfile(
    catalog,
    { ...policies, ...replicaMetadataPolicies },
    async bytes => createHash("sha256").update(bytes).digest("hex")
  );
  if (profile.hash !== registration.profileHash) throw migration();
  const initialized = assertObservedMainReplicaRegistration(observation, registration);
  return {
    registration,
    policies,
    initialized,
    library: {
      sourceId,
      generation,
      profileHash: profile.hash,
      schemaRevision: SCHEMA_REVISION,
      hasReplicaMaterial,
    },
  };
}

/** 实际catalog通过完整门禁后才恢复登记；局部策略只由受控宿主夹具注入。 */
export async function inspectMainReplicaRegistration(
  database: Database.Database,
  generation: string,
  registrations: ReplicaRegistrations,
  selectPolicies: (
    catalog: readonly TableDefinition[]
  ) => Readonly<Record<string, TablePolicy>> = requireMainReplicationPolicies
): Promise<MainReplicaRegistration | undefined> {
  const cookie = database.pragma("schema_version", { simple: true });
  const inspected = await inspectMainReplicaRegistrationObservation(
    {
      sourceId: mainReplicaSource(database),
      generation,
      hasReplicaMaterial: mainReplicaMaterial(database),
      catalog: readReplicationCatalog(database),
      state: mainReplicaState(database),
    },
    registrations,
    selectPolicies
  );
  if (cookie !== database.pragma("schema_version", { simple: true })) throw migration();
  if (inspected) assertMainReplicaRegistration(database, inspected.registration);
  return inspected;
}

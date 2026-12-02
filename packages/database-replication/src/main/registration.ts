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
export function assertMainReplicaRegistration(
  database: Database.Database,
  registration: ReplicaRegistration
): boolean {
  if (mainReplicaSource(database) !== registration.sourceId) throw migration();
  const state = database
    .prepare("SELECT source_id,epoch,actor_id,profile_hash FROM replica_state WHERE id='main'")
    .get() as
    | { source_id: string; epoch: string; actor_id: string; profile_hash: string }
    | undefined;
  if (state) {
    if (
      state.source_id !== registration.sourceId ||
      state.epoch !== registration.epoch ||
      state.actor_id !== registration.actor ||
      state.profile_hash !== registration.profileHash
    )
      throw migration();
    return true;
  }
  if (registration.phase === "active" || mainReplicaMaterial(database)) throw migration();
  return false;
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
  const sourceId = mainReplicaSource(database);
  if (!sourceId) {
    if (mainReplicaMaterial(database)) throw migration();
    return;
  }
  const registration = await registrations.read({ sourceId, generation });
  if (!registration) {
    if (mainReplicaMaterial(database)) throw migration();
    return;
  }
  if (registration.schemaRevision !== SCHEMA_REVISION) throw migration();
  const cookie = database.pragma("schema_version", { simple: true });
  const catalog = readReplicationCatalog(database);
  const policies = selectPolicies(catalog);
  const profile = await compileReplicationProfile(
    catalog,
    { ...policies, ...replicaMetadataPolicies },
    async bytes => createHash("sha256").update(bytes).digest("hex")
  );
  if (
    cookie !== database.pragma("schema_version", { simple: true }) ||
    profile.hash !== registration.profileHash
  )
    throw migration();
  const initialized = assertMainReplicaRegistration(database, registration);
  return {
    registration,
    policies,
    initialized,
    library: {
      sourceId,
      generation,
      profileHash: profile.hash,
      schemaRevision: SCHEMA_REVISION,
      hasReplicaMaterial: mainReplicaMaterial(database),
    },
  };
}

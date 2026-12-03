import path from "node:path";
import { mainReplicaStorageTypes } from "@tau/db-schema/main-replication";
import {
  assertMainReplicaRegistration,
  inspectMainReplicaRegistration,
} from "@tau/database-replication/main/registration";
import { mainReplicaCaptureTables } from "@tau/database-replication/main/storage";
import { prepareDriverReplicaJoin } from "@tau/database-replication/bootstrap-driver";
import { requireCurrentReplicaRegistration } from "@tau/database-replication/registration";
import { readReplicaCheckpoint } from "@tau/database-replication/checkpoint-transfer";
import { libraryObjectRoot, type ReplicaObjectProvider } from "@tau/database-replication/transport";
import { ReplicaDriver } from "../../modules/database-replication/driver";
import { desktopReplicaCodecs } from "../../modules/database-replication/codecs";
import {
  prepareDesktopReplicaLibrary,
  withPreparedDesktopReplicaLibrary,
} from "./replica-creation";

const installing = new Set<string>();

export async function installDesktopReplicaLibrary(
  input: Parameters<typeof prepareDesktopReplicaLibrary>[0] & {
    readonly checkpointProvider: Pick<ReplicaObjectProvider, "get">;
    readonly signal?: AbortSignal;
  }
) {
  const key = path.resolve(input.profileDirectory, "replica-candidates", input.id);
  if (installing.has(key)) throw new Error("REPLICA_CANDIDATE_BUSY: 原候选仍在安装");
  installing.add(key);
  const check = () => {
    input.check();
    input.signal?.throwIfAborted();
  };
  try {
    return await withPreparedDesktopReplicaLibrary(
      { ...input, check },
      async (prepared, db, owned) => {
        let registration = prepared.registration;
        const validate = () => {
          owned();
          assertMainReplicaRegistration(db, registration);
        };
        const current = async () => {
          validate();
          registration = await requireCurrentReplicaRegistration(input.registrations, registration);
          validate();
          if (!registration.enabled)
            throw new Error("REPLICA_REGISTRATION_PAUSED: 首次加入已暂停，原候选保留");
        };
        const inspected = await inspectMainReplicaRegistration(
          db,
          prepared.candidate.id,
          input.registrations,
          input.policies
        );
        if (!inspected) throw new Error("REPLICA_REGISTRATION_MIGRATION_REQUIRED: 候选缺少原登记");
        await current();
        const policies = inspected.policies;
        const configuration = {
          sourceId: registration.sourceId,
          generation: registration.generation,
          epoch: registration.epoch,
          actor: registration.actor,
          profileHash: registration.profileHash,
          tables: mainReplicaCaptureTables(policies),
        };
        const storeOptions = mainReplicaStorageTypes(policies).length
          ? (
              await import("../../modules/database-replication/main-storage")
            ).desktopMainReplicaStoreOptions(policies)
          : {};
        await current();
        await prepareDriverReplicaJoin(
          new ReplicaDriver({}, db),
          { configuration, policies, codecs: desktopReplicaCodecs, storeOptions },
          {
            check: validate,
            beforeCommit: current,
            async createDriver(image) {
              await current();
              return new ReplicaDriver({}, Buffer.from(image));
            },
            async checkpoint(profile) {
              await current();
              return readReplicaCheckpoint(
                {
                  async get(name) {
                    await current();
                    const value = await input.checkpointProvider.get(name);
                    await current();
                    return value;
                  },
                },
                `${libraryObjectRoot(registration.sourceId, registration.epoch)}data/${registration.schemaRevision}/${profile.hash}/`,
                profile
              );
            },
          }
        );
        await current();
        if (!assertMainReplicaRegistration(db, registration))
          throw new Error("REPLICA_REGISTRATION_MIGRATION_REQUIRED: 候选基线未就绪，禁止发布");
        registration = await input.registrations.update(registration, { phase: "active" });
        validate();
        return { ...prepared, registration };
      }
    );
  } finally {
    installing.delete(key);
  }
}

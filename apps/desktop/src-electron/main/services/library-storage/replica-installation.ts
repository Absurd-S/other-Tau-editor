import { mainReplicaStorageTypes } from "@tau/db-schema/main-replication";
import {
  assertMainReplicaRegistration,
  inspectMainReplicaRegistration,
} from "@tau/database-replication/main/registration";
import { mainReplicaCaptureTables } from "@tau/database-replication/main/storage";
import { prepareDriverReplicaJoin } from "@tau/database-replication/bootstrap-driver";
import { requireCurrentReplicaRegistration } from "@tau/database-replication/registration";
import {
  readReplicaJoinSource,
  cachedReplicaJoinRead,
  assertReplicaJoinSchema,
  type ReplicaJoinObjectProvider,
} from "@tau/database-replication/rollup-join";
import {
  initializeMainReplicaProfileHistory,
  recoverMainReplicaProfilePath,
} from "@tau/database-replication/main/profile-material";
import SCHEMA_REVISION from "@tau/db-schema/schema/main-version.json";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { desktopReplicaJoinPages } from "../../modules/database-replication/join-pages";
import { ReplicaDriver } from "../../modules/database-replication/driver";
import { desktopReplicaCodecs } from "../../modules/database-replication/codecs";
import { createReplicaChangesetFile } from "../../modules/database-replication/changeset-file";
import {
  prepareDesktopReplicaLibrary,
  withPreparedDesktopReplicaLibrary,
} from "./replica-creation";

export async function installDesktopReplicaLibrary(
  input: Parameters<typeof prepareDesktopReplicaLibrary>[0] & {
    readonly checkpointProvider: ReplicaJoinObjectProvider;
    readonly signal?: AbortSignal;
  }
) {
  const check = () => {
    input.check();
    input.signal?.throwIfAborted();
  };
  return withPreparedDesktopReplicaLibrary({ ...input, check }, async (prepared, db, owned) => {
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
      profileHash: inspected.profile.hash,
      tables: mainReplicaCaptureTables(policies),
    };
    const storeOptions = mainReplicaStorageTypes(policies).length
      ? (
          await import("../../modules/database-replication/main-storage")
        ).desktopMainReplicaStoreOptions(policies)
      : {};
    await current();
    const pageDirectory = path.join(
      input.profileDirectory,
      `replica-join-pages-${prepared.candidate.id}`
    );
    const pages = desktopReplicaJoinPages(pageDirectory);
    const cacheRead = cachedReplicaJoinRead(name => input.checkpointProvider.get(name), pages);
    let planningDirectory: string | undefined;
    try {
      await prepareDriverReplicaJoin(
        new ReplicaDriver({}, db),
        {
          configuration,
          policies,
          codecs: desktopReplicaCodecs,
          storeOptions: {
            ...storeOptions,
            resolvePreviousProfiles: async (database, profile, checkpoint) =>
              checkpoint?.profileHistory
                ? initializeMainReplicaProfileHistory(
                    database,
                    registration,
                    profile,
                    SCHEMA_REVISION,
                    checkpoint
                  )
                : (
                    await recoverMainReplicaProfilePath(
                      database,
                      registration,
                      profile,
                      SCHEMA_REVISION
                    )
                  ).previousProfiles,
          },
        },
        {
          check: validate,
          async beforeCommit() {
            await current();
            if (storeOptions.protocolEpoch !== undefined && storeOptions.protocolEpoch >= 2)
              await assertReplicaJoinSchema(
                input.checkpointProvider,
                registration,
                inspected.profile.hash,
                SCHEMA_REVISION,
                storeOptions.protocolEpoch,
                storeOptions.compatibleReadEpochs
              );
            await current();
          },
          async createDriver(image) {
            await current();
            planningDirectory ??= await fs.mkdtemp(path.join(os.tmpdir(), "tau-replica-plan-"));
            const filename = path.join(planningDirectory, randomUUID() + ".db");
            await fs.writeFile(filename, image, { flag: "wx", mode: 0o600 });
            return new ReplicaDriver({}, filename);
          },
          createChanges() {
            if (!planningDirectory) throw new Error("REPLICA_BOOTSTRAP_INVALID: 规划目录未就绪");
            return createReplicaChangesetFile(planningDirectory);
          },
          async checkpoint(profile) {
            await current();
            const list = input.checkpointProvider.list?.bind(input.checkpointProvider);
            return readReplicaJoinSource(
              {
                async get(name) {
                  await current();
                  const value = await cacheRead(name);
                  await current();
                  return value;
                },
                ...(list
                  ? {
                      async list(prefix: string, after?: string) {
                        await current();
                        const page = await list(prefix, after);
                        await current();
                        return page;
                      },
                    }
                  : {}),
              },
              registration,
              profile,
              SCHEMA_REVISION,
              storeOptions.protocolEpoch,
              undefined,
              storeOptions.compatibleReadEpochs
            );
          },
        }
      );
    } finally {
      if (planningDirectory) await fs.rm(planningDirectory, { recursive: true, force: true });
    }
    await current();
    if (!assertMainReplicaRegistration(db, registration))
      throw new Error("REPLICA_REGISTRATION_MIGRATION_REQUIRED: 候选基线未就绪，禁止发布");
    await pages.clear().catch(() => undefined);
    registration = await input.registrations.update(registration, { phase: "active" });
    validate();
    return { ...prepared, registration };
  });
}

import { app, type WebContents } from "electron";
import { randomUUID } from "node:crypto";
import { lstat, mkdir } from "node:fs/promises";
import { join } from "node:path";
import Database from "better-sqlite3";
import { acquireDatabaseSyncLock, assertDatabaseSyncLockOwned } from "@tau/db-schema/sync";
import {
  assertMainReplicaRegistration,
  mainReplicaSource,
} from "@tau/database-replication/main/registration";
import { requireCurrentReplicaRegistration } from "@tau/database-replication/registration";
import type {
  ReplicaRecoveryAction,
  ReplicaRecoveryResult,
} from "@/commands/contracts/library-storage";
import { backupLibrary } from "../../modules/database-replication/control";
import { runActivationWorker } from "../../modules/database-replication/activation-worker";
import { desktopReplicaRegistrations as registrations } from "../../modules/database-replication/registration-storage";
import { LibraryCreation } from "./creation";
import { libraryDatabaseFiles, withLibraryDatabaseSnapshot } from "./database-files";
import { normalizeLibraryName, requireRegularFile } from "./files";
import { libraryRegistry, getLibraryCatalog } from "./host";
import { createRecoveryCopy } from "./recovery-copy";
import { recoveryOwners, type RecoveryOwner } from "./recovery-owner";

const stale = () => new Error("REPLICA_PLAN_STALE");

export async function recoverReplica(
  sender: WebContents,
  name: string,
  locationId: string,
  action: ReplicaRecoveryAction
): Promise<ReplicaRecoveryResult> {
  const owner = recoveryOwners.get(sender);
  if (!owner || owner.name !== name || owner.locationId !== locationId) throw stale();
  owner.check();
  const { database: file, location } = libraryRegistry.paths(name, locationId);
  const release = acquireDatabaseSyncLock(file);
  try {
    const check = () => {
      owner.check();
      assertDatabaseSyncLockOwned(file);
    };
    await requireRegularFile(file);
    const info = await lstat(file, { bigint: true });
    const db = new Database(file, { readonly: true, fileMustExist: true });
    try {
      const version = db.pragma("data_version", { simple: true });
      const sourceId = mainReplicaSource(db);
      if (!sourceId || (location.sourceId && location.sourceId !== sourceId)) throw stale();
      const registration = await registrations.read({ sourceId, generation: location.id });
      if (!registration) throw stale();
      const current = () => {
        check();
        if (db.pragma("data_version", { simple: true }) !== version) throw stale();
      };
      current();
      if (!assertMainReplicaRegistration(db, registration)) throw stale();
      const preview = owner.preview;
      owner.preview = undefined;
      owner.pairing = undefined;
      if (action.kind === "repair") {
        if (!preview || action.token !== preview.token || preview.intent !== registration.intentId)
          throw stale();
        await requireRegularFile(preview.backup);
        current();
        await runActivationWorker(
          {
            kind: "repair-install",
            backup: preview.backup,
            file,
            device: info.dev,
            inode: info.ino,
            repair: preview.repair,
          },
          undefined,
          undefined,
          undefined,
          undefined,
          {
            async beforeRepair() {
              if (
                (await requireCurrentReplicaRegistration(registrations, registration)).intentId !==
                preview.intent
              )
                throw stale();
              current();
            },
          }
        );
        recoveryOwners.delete(sender);
        return { kind: "repair" };
      }
      const target = action.kind === "copy" ? normalizeLibraryName(action.name) : undefined;
      const parent = target
        ? await (await getLibraryCatalog()).pairingParent(name, target)
        : undefined;
      const directory = join(location.root, "backup");
      await mkdir(directory, { recursive: true, mode: 0o700 });
      if (!(await lstat(directory)).isDirectory()) throw stale();
      const backup = await backupLibrary(db, undefined, "before-recovery-" + randomUUID() + ".db");
      current();
      if (action.kind === "pair") {
        owner.pairing = { sourceId: registration.sourceId, epoch: registration.epoch };
        return { kind: "pair" };
      }
      if (action.kind === "copy" && target && parent) {
        const creation = new LibraryCreation({
          registry: libraryRegistry,
          transactionsDirectory: () => join(app.getPath("userData"), "library-transactions"),
          database: {
            ...libraryDatabaseFiles,
            create: filename =>
              createRecoveryCopy(
                { ...location, sourceId: registration.sourceId },
                backup,
                filename,
                current
              ),
          },
        });
        const created = await creation.create({ id: randomUUID(), parent, name: target });
        check();
        return { kind: "copy", location: created.location };
      }
      if (action.kind !== "preview") throw stale();
      const token = randomUUID();
      const { intentId: intent } = registration;
      const result = await withLibraryDatabaseSnapshot(backup, async snapshot => {
        let plan: RecoveryOwner["preview"];
        await runActivationWorker(
          {
            kind: "repair-preview",
            file: snapshot.name,
            registration,
          },
          undefined,
          undefined,
          undefined,
          undefined,
          {
            repair: repair => {
              plan = { token, repair, backup, intent };
            },
          }
        );
        return plan;
      });
      if (
        !result ||
        (await requireCurrentReplicaRegistration(registrations, registration)).intentId !== intent
      )
        throw stale();
      current();
      owner.preview = result;
      return { kind: "preview", token, affected: [...result.repair.affected] };
    } finally {
      db.close();
    }
  } finally {
    release();
  }
}

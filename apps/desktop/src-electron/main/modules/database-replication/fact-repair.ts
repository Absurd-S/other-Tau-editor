import { statSync } from "node:fs";
import Database from "better-sqlite3";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { assertMainReplicaRegistration } from "@tau/database-replication/main/registration";
import {
  recoverMainReplicaProfile,
  recoverMainReplicaProfilePath,
} from "@tau/database-replication/main/profile-material";
import { requireMainReplicationPolicies } from "@tau/db-schema/main-replication";
import SCHEMA_REVISION from "@tau/db-schema/schema/main-version.json";
import { assertCurrentMainSchema, ensureMainSchema } from "../main-schema";
import { desktopReplicaCodecs } from "./codecs";
import { desktopMainReplicaStoreOptions } from "./main-storage";
import { runReplicaUpgrade, type UpgradeJob } from "./upgrade";
import { ReplicaStore } from "@tau/database-replication/store";
import { ReplicaDriver, upgradeImageDigest } from "./driver";

export interface FactRepair {
  digest: string;
  changes: Uint8Array;
  tables: readonly string[];
  affected: readonly string[];
}

export function previewFactRepair(store: ReplicaStore, digest: string): FactRepair {
  if (
    store.driver.db
      .prepare(
        "SELECT 1 FROM replica_capture_batches UNION ALL SELECT 1 FROM replica_capture_parts LIMIT 1"
      )
      .get()
  )
    throw new Error("REPLICA_REPAIR_CAPTURE_PENDING");
  return { digest, ...store.previewFactRepair() };
}

/** 只在私有快照试装，正式库仍由普通开库流程接管升级。 */
export async function previewDesktopRepair(
  db: Database.Database,
  registration: UpgradeJob["registration"],
  check: () => void
) {
  const digest = upgradeImageDigest(db, check);
  if (!assertMainReplicaRegistration(db, registration)) throw new Error("REPLICA_PLAN_STALE");
  const hash = db.prepare("SELECT profile_hash FROM replica_state WHERE id='main'").pluck().get();
  if (typeof hash !== "string") throw new Error("REPLICA_PROFILE_CHANGED");
  let upgrade = false;
  try {
    assertCurrentMainSchema(db);
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !error.message.startsWith("REPLICA_REGISTRATION_MIGRATION_REQUIRED:")
    )
      throw error;
    upgrade = true;
  }
  const policies = upgrade
    ? (await recoverMainReplicaProfile(db, hash)).definition?.policies
    : requireMainReplicationPolicies(readReplicationCatalog(db));
  if (!policies) throw new Error("REPLICA_PROFILE_MATERIAL_MISSING");
  const { sourceId: source, epoch, actor } = registration;
  const driver = new ReplicaDriver({}, db);
  const store = await ReplicaStore.open(
    driver,
    { source, epoch, actor },
    policies,
    undefined,
    undefined,
    desktopReplicaCodecs,
    {
      ...desktopMainReplicaStoreOptions(policies),
      initialization: "resume",
      diagnosticRole: "candidate",
      resolvePreviousProfiles: async (_, profile) => {
        check();
        if (profile.hash !== hash) throw new Error("REPLICA_PROFILE_CHANGED");
        return (await recoverMainReplicaProfilePath(db, registration, profile, SCHEMA_REVISION))
          .previousProfiles;
      },
    }
  );
  let repair: FactRepair;
  try {
    repair = previewFactRepair(store, digest);
  } finally {
    store.close({ keepDatabase: true });
  }
  if (upgrade) {
    check();
    db.transaction(() => driver.applyVerified(Buffer.from(repair.changes), repair.tables))();
    const directory = await mkdtemp(join(tmpdir(), "tau-repair-upgrade-"));
    try {
      await runReplicaUpgrade(
        db,
        {
          kind: "upgrade",
          file: db.name,
          snapshot: join(directory, "upgrade.db"),
          registration,
          originalProfile: hash,
        },
        {
          check,
          confirm: async () => check(),
          migrate: ensureMainSchema,
          assertSchema: () => assertCurrentMainSchema(db),
        }
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
  check();
  return repair;
}

export async function installFactRepair(
  db: Database.Database,
  target: { backup: string; file: string; device: bigint; inode: bigint; repair: FactRepair },
  check: () => void,
  confirm: () => Promise<void>
) {
  const current = () => {
    check();
    const info = statSync(target.file, { bigint: true });
    if (info.dev !== target.device || info.ino !== target.inode)
      throw new Error("REPLICA_PLAN_STALE");
  };
  current();
  const driver = new ReplicaDriver({}, db);
  const { digest, changes, tables } = target.repair;
  const backup = new Database(target.backup, { readonly: true, fileMustExist: true });
  try {
    if (upgradeImageDigest(backup, check) !== digest) throw new Error("REPLICA_BACKUP_FAILED");
  } finally {
    backup.close();
  }
  const stamp = driver.stamp();
  if (upgradeImageDigest(db, check) !== digest) throw new Error("REPLICA_PLAN_STALE");
  await confirm();
  db.transaction(() => {
    // 原生页摘要只能在读快照上计算，取得写锁后再核对同一连接的外部提交水位。
    current();
    if (driver.stamp() !== stamp) throw new Error("REPLICA_PLAN_STALE");
    driver.applyVerified(changes, tables);
    if (db.prepare("PRAGMA foreign_key_check").get()) throw new Error("REPLICA_REPAIR_INVALID");
    current();
  }).immediate();
}

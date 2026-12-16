import fs from "node:fs/promises";
import { constants } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import exitSql from "@tau/db-schema/src/replication/exit.sql?raw";
import {
  mainReplicaMaterial,
  mainReplicaSource,
} from "@tau/database-replication/main/registration";
import type { LibraryLocation } from "@/commands/contracts/library-storage";
import { assertCurrentMainSchema, ensureMainSchema } from "../../modules/main-schema";
import { collectLibraryTree, copyLibraryTree, verifyLibrarySelection } from "./tree";
import { adaptLegacyLibraryCandidate, collectLegacyLibraryInventory } from "./legacy-inventory";
import { isMissingFile } from "./error";

async function copyRecoveryFiles(location: LibraryLocation, staging: string, backup: string) {
  const legacy = location.layout === "legacy";
  const tree = legacy
    ? (await collectLegacyLibraryInventory(location)).tree
    : await collectLibraryTree(location.root);
  const excluded = new Set([
    "library.json",
    "backup",
    "index",
    ...["", "-wal", "-shm", "-journal", ".lock"].map(suffix => location.name + suffix),
  ]);
  const keep = (relative: string) => !excluded.has(relative.split(path.sep)[0]);
  const original = await copyLibraryTree(
    location.root,
    staging,
    {
      directories: tree.directories.filter(keep),
      files: tree.files.filter(file => keep(file.relative)),
    },
    undefined,
    { sourceSelection: true }
  );
  await verifyLibrarySelection(location.root, original);
  await fs.copyFile(backup, path.join(staging, location.name), constants.COPYFILE_EXCL);
  if (legacy) await adaptLegacyLibraryCandidate(location, staging);
}

/** 只清理新副本的复制材料。原库及其安全登记、待发件和本机附件保持不变。 */
export async function createRecoveryCopy(
  location: LibraryLocation,
  backup: string,
  filename: string,
  check: () => void
) {
  const staging = path.dirname(filename);
  if (location.layout === "legacy") {
    // 旧版共享根包含默认建库位置，先在根外提取属于该库的文件。
    const temporary = await fs.mkdtemp(path.join(tmpdir(), "tau-recovery-"));
    try {
      await copyRecoveryFiles(location, temporary, backup);
      await copyLibraryTree(temporary, staging, await collectLibraryTree(temporary));
    } finally {
      await fs.rm(temporary, { recursive: true, force: true });
    }
  } else await copyRecoveryFiles(location, staging, backup);
  check();
  const oldBase = location.name.replace(/\.db$/, "");
  const newBase = path.basename(filename, ".db");
  for (const directory of ["sessions", "pdf-thumbnails", "vibe-learning"]) {
    const from = path.join(staging, directory, oldBase);
    const to = path.join(staging, directory, newBase);
    const exists = await fs.lstat(from).catch(error => {
      if (!isMissingFile(error)) throw error;
    });
    if (exists) await fs.rename(from, to);
  }
  await fs.rename(path.join(staging, location.name), filename);
  const db = new Database(filename, { fileMustExist: true });
  try {
    ensureMainSchema(db);
    assertCurrentMainSchema(db);
    const sourceId = mainReplicaSource(db);
    if (!sourceId || sourceId !== location.sourceId) throw new Error("REPLICA_PLAN_STALE");
    db.transaction(() => {
      check();
      db.exec(exitSql);
      if (mainReplicaMaterial(db) || db.prepare("PRAGMA foreign_key_check").get())
        throw new Error("REPLICA_RECOVERY_COPY_INVALID");
    }).immediate();
    db.pragma("wal_checkpoint(TRUNCATE)");
    return { sourceId };
  } finally {
    db.close();
  }
}

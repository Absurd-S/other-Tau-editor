import { activationDiagnostics } from "../database-replication/activation-diagnostics";
import type Database from "better-sqlite3";
import { realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isSafeResource } from "@tau/collaboration";
import { RESOURCE_REFERENCE_PREFIX, resourceReferenceId } from "@tau/db-schema/replication";
import databaseModule from "../database";
import { isLegacyResourcePreparation, preserveUnavailableResource } from "./legacy-resources";

export async function prepareLibraryResourceReference(
  database: { name: string; db: Database.Database },
  reference: string,
  resolvePath: (reference: string) => string | null,
  check: () => void,
  field = ""
): Promise<string> {
  const trace = activationDiagnostics();
  const detail = trace && {
    managed: reference.startsWith(RESOURCE_REFERENCE_PREFIX),
    collaboration: reference.startsWith("tau-collab"),
    blob: reference.startsWith("blob:"),
    inline: reference.startsWith("data:"),
    remote: /^https?:/i.test(reference),
    absolute: isAbsolute(reference),
    banner: field === "bannerBg",
  };
  trace?.at("resource-resolve", detail);
  const context = databaseModule.replicaResourceContext(database.name);
  const assertCurrent = () => {
    check();
    const current = databaseModule.replicaResourceContext(database.name);
    if (
      databaseModule.getDatabase(database.name) !== database.db ||
      current.locationId !== context.locationId ||
      current.directory !== context.directory
    )
      throw new Error("资源准备期间资料库来源已变化，原正文保留");
  };
  assertCurrent();
  if (reference.startsWith(RESOURCE_REFERENCE_PREFIX)) {
    if (
      !database.db
        .prepare("SELECT 1 FROM resource_blobs WHERE id=?")
        .get(resourceReferenceId(reference))
    )
      throw new Error("资源清单尚未接收，原引用保留");
    return reference;
  }
  const path = resolvePath(reference);
  if (!path) {
    if (isSafeResource(reference, field) && !reference.startsWith("tau-collab")) return reference;
    if (isLegacyResourcePreparation(database.db))
      return preserveUnavailableResource(
        database.db,
        reference,
        assertCurrent,
        "legacy-source-unresolved"
      );
    throw new Error("本机资源来源不可用，原引用保留");
  }
  if (database.db.inTransaction) throw new Error("资源读取不能持有业务写锁");
  trace?.at("resource-root", detail);
  const root = await realpath(join(context.directory, "resources"));
  let actual: string;
  try {
    trace?.at("resource-file", detail);
    actual = await realpath(path);
  } catch (error) {
    assertCurrent();
    const within = relative(resolve(context.directory, "resources"), resolve(path));
    if (
      (error as NodeJS.ErrnoException).code === "ENOENT" &&
      isLegacyResourcePreparation(database.db) &&
      within &&
      within !== ".." &&
      !within.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) &&
      !isAbsolute(within)
    ) {
      let parent = dirname(path);
      for (;;) {
        try {
          const actualParent = await realpath(parent),
            fromRoot = relative(root, actualParent);
          assertCurrent();
          if (
            fromRoot &&
            (fromRoot === ".." ||
              fromRoot.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) ||
              isAbsolute(fromRoot))
          )
            throw error;
          return preserveUnavailableResource(database.db, reference, assertCurrent);
        } catch (missing) {
          if ((missing as NodeJS.ErrnoException).code !== "ENOENT" || dirname(parent) === parent)
            throw missing;
          parent = dirname(parent);
        }
      }
    }
    throw error;
  }
  assertCurrent();
  const within = relative(root, actual);
  if (
    !within ||
    within === ".." ||
    within.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) ||
    isAbsolute(within)
  )
    throw new Error("库外文件尚未导入托管资源，原引用保留");
  trace?.at("resource-import", detail);
  return databaseModule.importReplicaResource(database.name, actual, assertCurrent);
}

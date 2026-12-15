import type Database from "better-sqlite3";
import os from "node:os";
import type { LibraryResourceContext } from "@tau/shared/resource-path";
import type { LibraryLocation } from "@/commands/contracts/library-storage";

export const resourceContextForLocation = (location: LibraryLocation): LibraryResourceContext => ({
  directory: location.root,
  home: os.homedir(),
  locationId: location.locationId,
  historicalDirectories: location.historicalRoots,
});

export type PublicationResourceContext = LibraryResourceContext & {
  localResourceIds?: ReadonlySet<string>;
};

/** 发布工作线程不能访问数据库。仅携带当前库已登记的原件身份，旧共享目录里可能还有其他库的文件。 */
export function resourceContextForPublication(
  db: Database.Database,
  location: LibraryLocation
): PublicationResourceContext {
  const ids = db.prepare("SELECT blob_id FROM resource_local_files").pluck().all() as string[];
  return { ...resourceContextForLocation(location), localResourceIds: new Set(ids) };
}

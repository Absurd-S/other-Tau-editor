import type { ReplicaProjectionScope } from "@tau/database-replication/projections";
import type Database from "better-sqlite3";
import type { ReplicationProfile } from "@tau/db-schema/replication";
import { contentReplicaProjection as createProjection } from "@tau/database-replication/main/content-projection";
import { getContentLength } from "@/utils/helper";

export function contentReplicaProjection(
  db: Database.Database,
  profile: ReplicationProfile,
  scope?: ReplicaProjectionScope
) {
  return createProjection(
    db,
    profile,
    {
      count: content => getContentLength(content as import("slate").Descendant[]),
    },
    scope
  );
}

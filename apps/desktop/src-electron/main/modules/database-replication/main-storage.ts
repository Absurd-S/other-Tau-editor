import type { TablePolicy } from "@tau/db-schema/replication";
import { mainReplicaStoreOptions } from "@tau/database-replication/main/storage";
import { contentReplicaProjection } from "./content-projection";
import { ContentDocumentStateTable } from "../tables/content-document-state";
import type { MainReplicaRootPorts } from "@tau/database-replication/main/retention-roots";

export function desktopMainReplicaStoreOptions(
  policies: Readonly<Record<string, TablePolicy>>,
  retention?: MainReplicaRootPorts
) {
  return mainReplicaStoreOptions(policies, {
    content: contentReplicaProjection,
    retention,
    readContentCheckpoint: (db, id) => ContentDocumentStateTable.read(db, id),
  });
}

import type { TablePolicy } from "@tau/db-schema/replication";
import { mainReplicaStoreOptions } from "@tau/database-replication/main/storage";
import { contentReplicaProjection } from "./content-projection";
import { whiteboardReplicaProjection } from "./whiteboard-projection";
import { ContentDocumentStateTable } from "../tables/content-document-state";

export function desktopMainReplicaStoreOptions(policies: Readonly<Record<string, TablePolicy>>) {
  return mainReplicaStoreOptions(policies, {
    content: contentReplicaProjection,
    whiteboard: whiteboardReplicaProjection,
    readContentCheckpoint: (db, id) => ContentDocumentStateTable.read(db, id),
  });
}

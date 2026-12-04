import { taskRecurrenceReplicaCodecs } from "@tau/database-replication/main/task-recurrence-projection";
import { storedFieldModels } from "@tau/database/model";
import {
  immutableJsonValueReplicaCodec,
  standardReplicaCodecs,
  tableModelReplicaCodec,
  whiteboardReplicaCodec,
  whiteboardDocumentReplicaCodec,
} from "@tau/collaboration/replication";
import { readResourceManifest, type ReplicaCodecs } from "@tau/db-schema/replication";
import { bytesHash } from "@tau/database-replication/transport";
import { validateContentContractsSync } from "@tau/database-replication/main/content-contracts";

export const mobileReplicaCodecs: ReplicaCodecs = {
  ...standardReplicaCodecs,
  "task-recurrence@1": taskRecurrenceReplicaCodecs["task-recurrence@1"],
  "data-table@2": tableModelReplicaCodec(storedFieldModels),
  "whiteboard-state@1": whiteboardReplicaCodec(validateContentContractsSync),
  "whiteboard-document@2": whiteboardDocumentReplicaCodec(validateContentContractsSync),
  "resource-manifest@1": immutableJsonValueReplicaCodec(value => {
    readResourceManifest(value, bytesHash);
  }),
};

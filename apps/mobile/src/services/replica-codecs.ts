import { mainReplicaCodecs } from "@tau/database-replication/main/codecs";
import { storedFieldModels } from "@tau/database/model";
import {
  immutableJsonValueReplicaCodec,
  tableModelReplicaCodec,
  whiteboardReplicaCodec,
  whiteboardDocumentReplicaCodec,
} from "@tau/collaboration/replication";
import {
  readResourceManifest,
  readResourceMaterial,
  type ReplicaCodecs,
} from "@tau/db-schema/replication";
import { bytesHash } from "@tau/database-replication/transport";
import { validateContentContractsSync } from "@tau/database-replication/main/content-contracts";

export const mobileReplicaCodecs: ReplicaCodecs = {
  ...mainReplicaCodecs,
  "data-table@2": tableModelReplicaCodec(storedFieldModels),
  "whiteboard-state@1": whiteboardReplicaCodec(validateContentContractsSync),
  "whiteboard-document@2": whiteboardDocumentReplicaCodec(validateContentContractsSync),
  "resource-manifest@1": immutableJsonValueReplicaCodec(value => {
    readResourceManifest(value, bytesHash);
  }),
  "resource-manifest@2": {
    ...immutableJsonValueReplicaCodec(value => {
      readResourceMaterial(value, bytesHash);
    }),
    wireCompatibleWith: ["resource-manifest@1"],
  },
};

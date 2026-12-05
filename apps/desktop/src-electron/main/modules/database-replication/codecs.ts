import { mainReplicaCodecs } from "@tau/database-replication/main/codecs";
import {
  whiteboardReplicaCodec,
  whiteboardDocumentReplicaCodec,
  tableModelReplicaCodec,
  immutableJsonValueReplicaCodec,
} from "@tau/collaboration/replication";
import { storedFieldModels as dataFieldModels } from "@tau/database/model";
import { validateContentContractsSync } from "@tau/db-schema/content-contracts-node";
import {
  readResourceManifest,
  readResourceMaterial,
  validateHistoryResourceSet,
  type ReplicaCodecs,
} from "@tau/db-schema/replication";
import { createHash } from "node:crypto";
import { historyResourceRowValidation } from "../collaboration/history-resource-admission";

export const desktopReplicaCodecs: ReplicaCodecs = {
  ...mainReplicaCodecs,
  "history-resources@1": {
    ...immutableJsonValueReplicaCodec(validateHistoryResourceSet),
    rowValidation: historyResourceRowValidation,
  },
  "resource-manifest@1": immutableJsonValueReplicaCodec(value => {
    readResourceManifest(value, bytes => createHash("sha256").update(bytes).digest("hex"));
  }),
  "resource-manifest@2": {
    ...immutableJsonValueReplicaCodec(value => {
      readResourceMaterial(value, bytes => createHash("sha256").update(bytes).digest("hex"));
    }),
    wireCompatibleWith: ["resource-manifest@1"],
  },
  "whiteboard-state@1": whiteboardReplicaCodec(validateContentContractsSync),
  "whiteboard-document@2": whiteboardDocumentReplicaCodec(validateContentContractsSync),
  "data-table@2": tableModelReplicaCodec(dataFieldModels),
};

import * as Y from "yjs";
import {
  CONTENT_ENTITY_NODE_CONTRACTS,
  contentMetadataReference,
  isContentEntityReference,
  type ContentEntityReference,
} from "@tau/db-schema/content-identities";
import { NodeTree } from "./node-tree";

/** 删除节点仍保留在结构中，撤销和历史恢复需要同一份稳定引用。 */
export function collectNodeDocumentEntityReferences(doc: Y.Doc): ContentEntityReference[] {
  const tree = new NodeTree(doc),
    references = new Map<string, ContentEntityReference>();
  try {
    for (const [id] of tree.nodes) {
      const contract = tree.contract(id),
        entity = contract && CONTENT_ENTITY_NODE_CONTRACTS[contract.type];
      if (contract?.domain !== "editor-node") continue;
      const properties = tree.properties(id).toJSON();
      if (entity && contract.owner === entity.owner) {
        const reference = properties.entityRef;
        if (!isContentEntityReference(reference) || reference.kind !== entity.kind)
          throw new Error("正文实体槽缺少稳定身份");
        references.set(
          JSON.stringify([reference.sourceId, reference.kind, reference.entityId]),
          reference
        );
      }
      const metadata = contentMetadataReference(properties, contract.owner, contract.type);
      if (metadata)
        references.set(
          JSON.stringify([metadata.sourceId, metadata.kind, metadata.entityId]),
          metadata
        );
    }
    return [...references.values()];
  } finally {
    tree.dispose();
  }
}

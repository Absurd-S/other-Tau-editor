import type * as Y from "yjs";
import {
  contractResourceSpecs,
  contentResourceSlots,
  contentResourceValues,
} from "@tau/db-schema/content-resources";
import { NodeTree } from "@tau/collaboration";
import {
  CONTENT_ENTITY_NODE_CONTRACTS,
  isContentEntityReference,
  type ContentEntityReference,
} from "@tau/db-schema/content-identities";

export type RetainedNodeState = Y.Doc | ContentEntityReference[];

export interface CandidateResources {
  references: Set<string>;
  banner?: string;
}

export function readEntityReferences(doc: Y.Doc, resources?: CandidateResources) {
  const tree = new NodeTree(doc);
  try {
    const references: ContentEntityReference[] = [];
    const banner = doc.getMap("meta").get("bannerBg");
    if (resources && typeof banner === "string" && banner) resources.banner = banner;
    for (const id of tree.nodes.keys()) {
      const contract = tree.contract(id);
      if (resources && contract) {
        const specs = contractResourceSpecs(contract);
        for (const slot of contentResourceSlots(tree.properties(id).toJSON(), specs))
          for (const reference of contentResourceValues(slot)) resources.references.add(reference);
      }
      const entity = contract && CONTENT_ENTITY_NODE_CONTRACTS[contract.type];
      if (!contract || !entity || contract.owner !== entity.owner) continue;
      const reference = tree.properties(id).get("entityRef");
      if (!isContentEntityReference(reference) || reference.kind !== entity.kind)
        throw new Error("实体引用缺少稳定来源身份");
      references.push(reference);
    }
    return references;
  } finally {
    tree.dispose();
  }
}

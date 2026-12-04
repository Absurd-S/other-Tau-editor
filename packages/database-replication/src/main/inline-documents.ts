import { mapContractDocumentResources, type ContentNode } from "@tau/collaboration";
import type { ContentContractDictionary } from "@tau/db-schema/content-contracts";
import { inspectStoredContent } from "./content-document";
import { validateContentContractsSync } from "./content-contracts";

export interface InlineDocumentPreparation {
  content(
    nodes: readonly unknown[],
    contracts?: ContentContractDictionary
  ): Promise<{
    content: readonly unknown[];
    contracts: ContentContractDictionary;
  }>;
  resource(reference: string): Promise<string>;
  check(): void;
}

export async function prepareInlineDocumentMaterial(
  input: { content: readonly unknown[]; contracts?: ContentContractDictionary },
  access: InlineDocumentPreparation
) {
  let prepared;
  try {
    const contracts = validateContentContractsSync(input.contracts);
    inspectStoredContent(input.content as ContentNode[], contracts);
    prepared = { content: input.content, contracts };
  } catch {
    prepared = await access.content(
      input.content,
      input.contracts as ContentContractDictionary | undefined
    );
  }
  access.check();
  const mapped = await mapContractDocumentResources(
    {
      title: "",
      bannerBg: "",
      bannerPosition: "center",
      content: prepared.content as ContentNode[],
    },
    prepared.contracts,
    async reference => {
      access.check();
      const result = await access.resource(reference);
      access.check();
      return result;
    }
  );
  return { content: mapped.content, contracts: prepared.contracts };
}

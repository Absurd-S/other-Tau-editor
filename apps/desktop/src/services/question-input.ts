import type { Descendant } from "slate";
import type { ContentContractDictionary } from "@tau/db-schema/content-contracts";
export async function prepareQuestionText<
  T extends {
    prompt?: Descendant[];
    detail?: Descendant[];
    promptContracts?: ContentContractDictionary;
    detailContracts?: ContentContractDictionary;
  },
>(payload: T): Promise<T> {
  if (payload.prompt === undefined && payload.detail === undefined) return payload;
  const [{ getFlashcardKit }, { desktopContentPlugins }] = await Promise.all([
    import("@/services/editorKit"),
    import("../../shared/content-plugins"),
  ]);
  const catalog = await desktopContentPlugins.prepareEditorContracts(getFlashcardKit().extensions);
  const result = { ...payload };
  for (const field of ["prompt", "detail"] as const) {
    const contracts = field === "prompt" ? "promptContracts" : "detailContracts";
    const content = payload[field];
    if (content === undefined) continue;
    const prepared = await catalog.createDocument(content, payload[contracts]);
    Object.assign(result, { [field]: prepared.content, [contracts]: prepared.contracts });
  }
  return result;
}

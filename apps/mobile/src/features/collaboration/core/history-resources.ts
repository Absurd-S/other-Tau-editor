import type { DocumentHistoryPreview } from "@tau/collaboration";
import { isSafeResource, mapContractDocumentResources } from "@tau/collaboration";
import { canonicalJson, RESOURCE_REFERENCE_PREFIX } from "@tau/db-schema/replication";
import {
  calculateHistoryResourceCandidate,
  type ScopedHistoryResourceCommit,
  type LocalHistoryResourceVersion,
} from "../../../services/content-history-resources";

export async function verifyHistoryVersionResources(
  version: LocalHistoryResourceVersion,
  check: () => void
): Promise<ScopedHistoryResourceCommit> {
  const computed = await calculateHistoryResourceCandidate(version.resourceCandidate, check);
  if (
    computed.versionId !==
    JSON.stringify([version.resourceScope.expectedDocumentId, version.versionKey])
  )
    throw new Error("CONTENT_HISTORY_CONFLICT: 资源依据与历史版本不一致");
  if (
    version.resourceInventory &&
    canonicalJson(version.resourceInventory) !== canonicalJson(computed.value)
  )
    throw new Error("CONTENT_HISTORY_CONFLICT: 历史资源清单与回放不一致");
  return { ...computed, scope: version.resourceScope };
}

export async function localizeHistoryPreview(
  preview: DocumentHistoryPreview,
  target: ScopedHistoryResourceCommit,
  previous: ScopedHistoryResourceCommit | undefined,
  resolve: (reference: string, proof: ScopedHistoryResourceCommit) => Promise<string>,
  check: () => void
) {
  let pending = 0;
  const unavailable = new Set<string>(),
    inspected = new Map<string, "ready" | "pending" | "unavailable">();
  const inspect = async (id: string, proof: ScopedHistoryResourceCommit) => {
    const reference = `${RESOURCE_REFERENCE_PREFIX}${id}`;
    check();
    try {
      await resolve(reference, proof);
      check();
      return "ready" as const;
    } catch (error) {
      check();
      if (String(error).includes("RESOURCE_ORIGINAL_UNAVAILABLE")) return "unavailable" as const;
      if (String(error).includes("RESOURCE_PENDING")) return "pending" as const;
      throw error;
    }
  };
  for (const id of target.value.resources) {
    const status = await inspect(id, target);
    inspected.set(`${RESOURCE_REFERENCE_PREFIX}${id}`, status);
    if (status === "unavailable") unavailable.add(id);
  }
  let previousUnavailable = Boolean(previous?.value.unresolved.length);
  if (previous)
    for (const id of previous.value.resources)
      if ((await inspect(id, previous)) === "unavailable") previousUnavailable = true;
  preview.value = await mapContractDocumentResources(
    preview.value,
    preview.contracts,
    async (reference, field) => {
      check();
      if (reference.startsWith(RESOURCE_REFERENCE_PREFIX)) {
        if (inspected.get(reference) === "unavailable") return "";
        if (inspected.get(reference) === "pending") pending++;
        return reference;
      }
      return !reference.startsWith("tau-collab") && isSafeResource(reference, field)
        ? reference
        : "";
    }
  );
  check();
  preview.unavailableResourceCount = target.value.unresolved.length + unavailable.size;
  preview.pendingResourceCount = pending;
  if (preview.unavailableResourceCount) {
    preview.canRestore = false;
    preview.canUndo = false;
  }
  if (previousUnavailable) preview.canUndo = false;
  return preview;
}

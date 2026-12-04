import { ContentIdentityTable } from "./entity-identities";
import { isContentEntityReference } from "@tau/db-schema/content-identities";
import type Database from "better-sqlite3";

/** 来源采用文档稳定身份，设备本机content_id不参与转出槽位。 */
export function documentTaskOrigin(
  database: Database.Database,
  contentId: number,
  taskId: string
): string | null {
  const document = database
    .prepare("SELECT document_id FROM content_documents WHERE content_id=?")
    .pluck()
    .get(contentId);
  if (typeof document === "string" && document.length && taskId.length)
    return JSON.stringify(["document-task", document, taskId]);
  if (database.prepare("SELECT 1 FROM replica_state LIMIT 1").get())
    throw new Error("正文任务尚未建立稳定来源，保留原文并等待准备");
  return null;
}

export function documentTaskGroupPatch(
  database: Database.Database,
  node: Record<string, unknown>,
  contracts?: import("@tau/db-schema/content-contracts").ContentContractDictionary
): Record<string, unknown> | null {
  if (node.type !== "check-list-item" || !node.taskGroup || typeof node.taskGroup !== "object")
    return null;
  const contractId = typeof node.tauContract === "string" ? node.tauContract : undefined;
  const raw =
    contractId && !contracts
      ? database
          .prepare("SELECT definition FROM content_contract_definitions WHERE hash=?")
          .pluck()
          .get(contractId)
      : undefined;
  const contract =
    contractId &&
    (contracts?.[contractId] ?? (typeof raw === "string" ? JSON.parse(raw) : undefined));
  if (!contract || contract.owner !== "tau.check-list-item") return null;
  const binding = node.taskGroup as Record<string, unknown>;
  if (binding.unresolved === true || isContentEntityReference(binding.reference)) return null;
  const row =
    typeof binding.id === "number" &&
    Number.isSafeInteger(binding.id) &&
    typeof binding.createdAt === "number" &&
    Number.isSafeInteger(binding.createdAt)
      ? database
          .prepare("SELECT id FROM todo_group WHERE id=? AND create_time=? AND is_system=0")
          .get(binding.id, binding.createdAt)
      : undefined;
  if (!row) return { taskGroup: { ...binding, reference: null, unresolved: true } };
  ContentIdentityTable.establishBaseline(database);
  return {
    taskGroup: {
      ...binding,
      reference: ContentIdentityTable.reference(database, "todo-group", binding.id as number),
    },
  };
}

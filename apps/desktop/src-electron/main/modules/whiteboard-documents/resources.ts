import { basename } from "node:path";
import { readResourceAliases, type ResourceAlias } from "@tau/collaboration/replication";
import type Database from "better-sqlite3";
import { isSafeResource } from "@tau/collaboration";
import { whiteboardResourceReferences, type WhiteboardResourceInput } from "./resource-references";
import { canonicalJson, resourceReferenceId, sqlValue } from "@tau/db-schema/replication";
import type { CollaborationAssetService } from "../collaboration/asset-service";
import databaseModule from "../database";
import { prepareReplicaWrite } from "../database-replication/managed";
import { prepareReplicaFileForDatabase } from "../content-runtime/file-source-input";
import { hasReplicaResources } from "../content-runtime/resource-input-guard";

export async function prepareWhiteboardResources(
  db: Database.Database,
  documentId: string,
  state: WhiteboardResourceInput,
  assets: CollaborationAssetService,
  options: {
    force?: boolean;
    historical?: boolean;
    url?: string;
    extraReferences?: readonly string[];
    check?: () => void;
  } = {}
): Promise<Record<string, ResourceAlias>> {
  if (!options.force && !hasReplicaResources(db)) return {};
  if (db.inTransaction) throw new Error("白板资源准备不能持有业务写锁");
  const name = [...databaseModule.databases].find(([, connection]) => connection === db)?.[0];
  if (!name) throw new Error("白板资源所属资料库未连接");
  const check = () => {
    options.check?.();
    if (!db.open || databaseModule.getDatabase(name) !== db)
      throw new Error("白板资源所属连接已变化，原件保留");
  };
  check();
  const stored = db
    .prepare("SELECT resources FROM whiteboard_documents WHERE document_id=?")
    .pluck()
    .get(documentId) as string | undefined;
  const aliases: Record<string, ResourceAlias> =
    stored === undefined ? {} : readResourceAliases([sqlValue(stored)]);
  const original = "references" in state ? state : whiteboardResourceReferences(documentId, state);
  const { owner } = original;
  const references = new Set([...original.references, ...(options.extraReferences ?? [])]);
  if (options.historical)
    for (const id of new Set([owner, documentId]))
      for (const reference of assets.ownedReferences(id)) references.add(reference);
  for (const reference of references) {
    check();
    if (/^https?:\/\//i.test(reference) && isSafeResource(reference)) continue;
    if (Object.hasOwn(aliases, reference)) {
      const alias = aliases[reference];
      if (
        !alias ||
        !db
          .prepare("SELECT 1 FROM resource_blobs WHERE id=?")
          .get(resourceReferenceId(alias.reference))
      )
        throw new Error("白板历史资源清单缺失，原映射保留");
      continue;
    }
    const input = reference.startsWith("tau-collab-")
      ? await assets.resolveReference(options.url ?? "", owner, reference)
      : reference;
    check();
    const metadata = reference.startsWith("tau-collab-")
      ? await assets.inspectTransferFile(options.url ?? "", owner, reference)
      : assets.resourceMetadata(owner, reference);
    aliases[reference] = {
      reference: await prepareReplicaFileForDatabase(db, input, check),
      name: metadata?.name ?? basename(input),
      mime: metadata?.mime ?? "application/octet-stream",
    };
  }
  const ready = prepareReplicaWrite(db);
  if (ready) await ready;
  check();
  return db.transaction(() => {
    check();
    const current = db
      .prepare("SELECT resources FROM whiteboard_documents WHERE document_id=?")
      .pluck()
      .get(documentId) as string | undefined;
    if (current === undefined) return aliases;
    const latest = readResourceAliases([sqlValue(current)]);
    for (const [key, value] of Object.entries(aliases))
      if (Object.hasOwn(latest, key) && canonicalJson(latest[key]) !== canonicalJson(value))
        throw new Error("白板原件映射在准备期间变化，原材料保留");
    const merged = { ...latest, ...aliases };
    if (canonicalJson(merged) !== canonicalJson(latest))
      db.prepare("UPDATE whiteboard_documents SET resources=? WHERE document_id=?").run(
        canonicalJson(merged),
        documentId
      );
    return merged;
  })();
}

export async function resolveWhiteboardResource(
  db: Database.Database,
  documentId: string,
  reference: string,
  check: () => void
): Promise<string | undefined> {
  check();
  const raw = db
    .prepare("SELECT resources FROM whiteboard_documents WHERE document_id=?")
    .pluck()
    .get(documentId) as string | undefined;
  const aliases: Record<string, ResourceAlias> =
    raw === undefined ? {} : readResourceAliases([sqlValue(raw)]);
  const canonical = Object.hasOwn(aliases, reference)
    ? aliases[reference]?.reference
    : reference.startsWith("tau-resource:")
      ? reference
      : undefined;
  if (!canonical) return;
  const name = [...databaseModule.databases].find(([, connection]) => connection === db)?.[0];
  if (!name) throw new Error("白板资源所属资料库未连接");
  const path = await databaseModule.resolveReplicaResource(name, canonical, check);
  check();
  if (!path) throw new Error("白板原资源尚未到齐，原引用保留");
  return path;
}

export async function whiteboardResourceFile(
  db: Database.Database,
  documentId: string,
  reference: string,
  check: () => void
) {
  const path = await resolveWhiteboardResource(db, documentId, reference, check);
  if (!path) return;
  const raw = db
    .prepare("SELECT resources FROM whiteboard_documents WHERE document_id=?")
    .pluck()
    .get(documentId) as string | undefined;
  const aliases = raw === undefined ? {} : readResourceAliases([sqlValue(raw)]);
  const alias = aliases[reference];
  return { path, name: alias?.name, mime: alias?.mime };
}

export function whiteboardResourceAlias(
  db: Database.Database,
  documentId: string,
  reference: string
): ResourceAlias | undefined {
  const raw = db
    .prepare("SELECT resources FROM whiteboard_documents WHERE document_id=?")
    .pluck()
    .get(documentId) as string | undefined;
  const aliases = raw === undefined ? {} : readResourceAliases([sqlValue(raw)]);
  return Object.hasOwn(aliases, reference) ? aliases[reference] : undefined;
}

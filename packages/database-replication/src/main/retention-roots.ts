import { readDocumentState } from "@tau/collaboration";
import { isReplicaBytes } from "../bytes";
import { replicaResourceFactSql } from "../resource-facts";
import type Database from "better-sqlite3";
import type { MainReplicaStorage } from "@tau/db-schema/main-replication";
import { inspectNodeDocumentResources } from "@tau/collaboration";
import {
  canonicalJson,
  readResourceMaterial,
  resourceReferenceId,
  resourceValueReference,
  type RowReference,
} from "@tau/db-schema/replication";
import * as Y from "yjs";
import type { ReplicaRootContributor } from "../retention-roots";
import { bytesHash } from "../objects";
import { pendingContentHistorySql } from "./content-publication";

export interface MainReplicaRootPorts {
  readonly resources?: () => { readonly complete: boolean; readonly ids: Iterable<string> };
  readonly content?: ReplicaRootContributor;
}

function resourceId(ref: RowReference): string {
  const key = JSON.parse(ref.key),
    value = key?.[0]?.[1]?.values?.[0]?.value;
  const id = resourceReferenceId(`tau-resource:${String(value)}`);
  if (canonicalJson(ref) !== canonicalJson(resourceValueReference(`tau-resource:${id}`).target))
    throw new Error("REPLICA_ROOTS_INVALID");
  return id;
}

/** 本机物化副本保守持有原件；正文缓存与资源活动须由各端证明完整。 */
export function mainReplicaRootContributor(
  types: readonly MainReplicaStorage[],
  ports: MainReplicaRootPorts
): ReplicaRootContributor {
  const contains = (db: Database.Database, ref: RowReference) => {
    const id = resourceId(ref),
      raw = db.prepare("SELECT manifest FROM resource_blobs WHERE id=?").pluck().get(id);
    if (typeof raw !== "string") return false;
    return readResourceMaterial(JSON.parse(raw), bytesHash).rootHash === id;
  };
  return {
    contains,
    facts: (db, handler) =>
      ports.content?.facts?.(db, handler) ?? { complete: false, identities: [] },
    read(db) {
      const roots = new Map<string, RowReference>();
      const keep = (reference: string) => {
        const target = resourceValueReference(reference).target;
        roots.set(canonicalJson(target), target);
      };
      const pins = ports.resources?.();
      let complete = pins?.complete === true;
      if (pins) for (const id of pins.ids) keep(`tau-resource:${id}`);
      const cached = db
        .prepare(
          `SELECT b.id FROM resource_blobs b WHERE EXISTS(SELECT 1 FROM resource_local_files f WHERE f.blob_id=b.id) OR NOT ${replicaResourceFactSql(db, "b.id")}`
        )
        .pluck()
        .iterate();
      for (const id of cached) {
        if (typeof id !== "string") throw new Error("REPLICA_ROOTS_INVALID");
        keep(`tau-resource:${id}`);
      }
      if (types.includes("content")) {
        if (
          db.prepare("SELECT 1 FROM content_document_intents LIMIT 1").get() ||
          db
            .prepare(`SELECT 1 FROM content_documents d WHERE ${pendingContentHistorySql} LIMIT 1`)
            .get() ||
          db
            .prepare(
              "SELECT 1 FROM content_history_versions v WHERE json_extract(v.metadata,'$.kind')='edit' AND json_extract(v.metadata,'$.sealed') IS NOT 1 LIMIT 1"
            )
            .get()
        )
          complete = false;
        const states = db
          .prepare("SELECT state,state_hash FROM content_document_states")
          .iterate() as Iterable<{ state: Uint8Array; state_hash: string }>;
        for (const { state: stored, state_hash } of states) {
          const state = readDocumentState(stored);
          if (!isReplicaBytes(state) || bytesHash(state) !== state_hash)
            throw new Error("REPLICA_ROOTS_INVALID");
          const doc = new Y.Doc({ gc: false });
          try {
            Y.applyUpdate(doc, state);
            const resources = inspectNodeDocumentResources(doc, bytesHash);
            if (resources.unresolved.length) complete = false;
            for (const id of resources.resources) keep(`tau-resource:${id}`);
          } finally {
            doc.destroy();
          }
        }
        const hot = ports.content?.read(db);
        complete &&= hot?.complete === true;
        if (hot)
          for (const ref of hot.roots) {
            resourceId(ref);
            roots.set(canonicalJson(ref), ref);
          }
      }
      return { complete, roots: roots.values() };
    },
  };
}

import { entityRetentionProjection } from "@tau/database-replication/main/retained-references";
import type Database from "better-sqlite3";
import * as Y from "yjs";
import { WhiteboardModel } from "@tau/collaboration";
import { validateContentContractsSync } from "@tau/db-schema/content-contracts-node";
import type { ReplicationProfile } from "@tau/db-schema/replication";
import { WhiteboardDocumentRepository } from "../whiteboard-documents/repository";
import type { ReplicaProjector } from "@tau/database-replication/projections";

export function whiteboardReplicaProjection(
  database: Database.Database,
  profile: ReplicationProfile
): ReplicaProjector {
  const db = new Proxy(database, {
    get(target, key) {
      if (key === "prepare") return (sql: string) => target.prepare(sql).safeIntegers(false);
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const entities = entityRetentionProjection(db, profile);
  const repository = new WhiteboardDocumentRepository(db, ""),
    table = profile.tables.find(table => table.name === "whiteboard_documents");
  const documentIndex = table?.columns.findIndex(column => column.name === "document_id") ?? -1;
  const pages = profile.tables.find(table => table.name === "white_board_contents"),
    pageIndex = pages?.columns.findIndex(column => column.name === "page_key") ?? -1;
  const tables = [
    ...entities.tables,
    "whiteboard_documents",
    "white_boards",
    "whiteboard_document_pages",
    "whiteboard_entity_relations",
  ];
  return {
    tables,
    apply(changes) {
      const ids = new Set<string>();
      if (changes === undefined)
        for (const id of db
          .prepare("SELECT document_id FROM whiteboard_documents")
          .pluck()
          .all() as string[])
          ids.add(id);
      else
        for (const row of changes) {
          if (row.table === table?.name)
            for (const value of [row.oldValues[documentIndex], row.newValues[documentIndex]])
              if (typeof value === "string") ids.add(value);
          if (row.table === pages?.name)
            for (const value of [row.oldValues[pageIndex], row.newValues[pageIndex]])
              if (typeof value === "string") {
                const key: unknown = JSON.parse(value);
                if (
                  !Array.isArray(key) ||
                  key.length !== 2 ||
                  key.some(item => typeof item !== "string")
                )
                  throw new Error("白板页稳定槽位无效");
                ids.add(key[0]);
              }
        }
      let changed = false;
      for (const id of ids) {
        const state = db
          .prepare("SELECT state FROM whiteboard_documents WHERE document_id=?")
          .pluck()
          .get(id);
        if (state === undefined) continue;
        if (!(state instanceof Uint8Array)) throw new Error("白板协同状态缺失");
        const doc = new Y.Doc({ gc: false }),
          model = new WhiteboardModel(doc);
        try {
          Y.applyUpdate(doc, state);
          model.validateWithContracts(validateContentContractsSync(model.contracts.toJSON()));
          changed = repository.replicate(id, model) || changed;
        } finally {
          model.dispose();
          doc.destroy();
        }
      }
      changed = entities.apply() || changed;
      return changed ? tables : [];
    },
  };
}

import { readDocumentState } from "@tau/collaboration";
import { isReplicaBytes } from "../bytes";
import type Database from "better-sqlite3";
import * as Y from "yjs";
import {
  NODE_DOCUMENT_MAX_BYTES,
  readDocumentIdentity,
  readNodeDocument,
} from "@tau/collaboration";
import { createContentMetrics } from "@tau/db-schema/content-metrics";
import type { ContentContractDictionary } from "@tau/db-schema/content-contracts";
import { INLINE_CONTENT_STORAGE_VERSION } from "@tau/db-schema";
import { createHash } from "../crypto";
import { RecoveryRowStore } from "../recovery-rows";
import { validateContentContractsSync } from "./content-contracts";
import { validateStoredContent } from "./content-document";
import { storeContractDictionary } from "./content-contract-store";

/** 只补回有出生证明及实际正文材料的主行，不从拥有者标题或空数组制造正文。 */
export function prepareLegacyContentHeaders(
  db: Database.Database,
  input: {
    readonly source: string;
    readonly check: () => void;
  }
) {
  const tables = [
    "content_documents",
    "content_document_states",
    "content_document_blocks",
    "content_document_node_blocks",
    "content_document_block_counts",
  ];
  const originals = new RecoveryRowStore(db, input.source, new Set(tables));
  const decoder = new TextDecoder(db.pragma("encoding", { simple: true }) as string, {
    fatal: true,
    ignoreBOM: true,
  });
  const candidates = db
    .prepare(`SELECT content_id FROM(
    SELECT content_id FROM content_documents UNION SELECT content_id FROM content_document_blocks UNION SELECT content_id FROM content_document_states
  ) WHERE NOT EXISTS(SELECT 1 FROM contents c WHERE c.id=content_id) ORDER BY content_id`)
    .safeIntegers(true)
    .pluck()
    .all() as bigint[];
  const restored: bigint[] = [],
    unresolved: { content: bigint; code: string }[] = [];
  for (const id of candidates) {
    input.check();
    const result = db
      .transaction(() => {
        input.check();
        if (db.prepare("SELECT 1 FROM contents WHERE id=?").get(id)) return;
        if (db.prepare("SELECT 1 FROM replica_state LIMIT 1").get())
          throw new Error("REPLICA_LEGACY_ACTIVE: 已有会话须显式恢复原主行");
        const births = db
          .prepare(
            "SELECT DISTINCT created_at FROM entity_identities WHERE entity_kind='content' AND local_id=? AND retired_at IS NULL"
          )
          .safeIntegers(true)
          .pluck()
          .all(id);
        if (births.length !== 1 || typeof births[0] !== "bigint") return "content-birth-unresolved";
        const blocks = db
          .prepare(
            "SELECT block_id,CAST(content AS BLOB) AS content,typeof(content) AS storage,count FROM content_document_blocks WHERE content_id=? ORDER BY position,block_id"
          )
          .safeIntegers(true)
          .all(id) as { block_id: string; content: Uint8Array; storage: string; count: bigint }[];
        let content: string | null = null,
          count = 0n;
        let metadata:
          | { documentId: string; contracts: ContentContractDictionary; revision: string }
          | undefined;
        if (blocks.length) {
          for (const block of blocks) {
            let value: unknown;
            try {
              if (block.storage !== "text") return "content-block-invalid";
              value = JSON.parse(decoder.decode(block.content));
            } catch {
              return "content-block-invalid";
            }
            if (
              !value ||
              typeof value !== "object" ||
              Array.isArray(value) ||
              !Array.isArray(Reflect.get(value, "children")) ||
              typeof block.count !== "bigint" ||
              block.count < 0n
            )
              return "content-block-invalid";
            count += block.count;
          }
        } else {
          const state = db
            .prepare(`SELECT s.state,s.state_hash,s.projection_revision,d.document_id,d.revision
          FROM content_document_states s LEFT JOIN content_documents d USING(content_id) WHERE s.content_id=?`)
            .get(id) as
            | {
                state: Uint8Array;
                state_hash: string;
                projection_revision: string;
                document_id: string | null;
                revision: string | null;
              }
            | undefined;
          if (!state) return "content-snapshot-unresolved";
          if (isReplicaBytes(state.state)) state.state = readDocumentState(state.state);
          if (
            !isReplicaBytes(state.state) ||
            state.state.byteLength > NODE_DOCUMENT_MAX_BYTES ||
            createHash("sha256").update(state.state).digest("hex") !== state.state_hash
          )
            return "content-state-invalid";
          if (
            (state.revision !== null && state.projection_revision !== state.revision) ||
            db.prepare("SELECT 1 FROM content_document_intents WHERE content_id=? LIMIT 1").get(id)
          )
            return "content-state-pending";
          const storedRules = db
            .prepare("SELECT rules FROM content_document_block_counts WHERE content_id=?")
            .pluck()
            .get(id);
          const doc = new Y.Doc({ gc: false });
          try {
            Y.applyUpdate(doc, state.state);
            if (
              doc.store.pendingStructs ||
              doc.store.pendingDs ||
              (state.document_id !== null &&
                readDocumentIdentity(doc).documentId !== state.document_id)
            )
              return "content-state-incomplete";
            const snapshot = readNodeDocument(doc);
            const contracts = validateContentContractsSync(
              doc.getMap("node-tree:contracts").toJSON() as ContentContractDictionary
            );
            validateStoredContent(snapshot.content, contracts);
            content = JSON.stringify(snapshot.content);
            const rules =
              typeof storedRules === "string"
                ? JSON.parse(storedRules)
                : Object.values(contracts)
                    .filter(contract => contract.domain === "editor-node")
                    .map(contract => ({ type: contract.type, textFields: contract.textFields }));
            count = BigInt(createContentMetrics(rules).count(snapshot.content));
            if (state.document_id === null)
              metadata = {
                documentId: readDocumentIdentity(doc).documentId,
                contracts,
                revision: createHash("sha256")
                  .update(content)
                  .update("\n")
                  .update(JSON.stringify(contracts))
                  .digest("hex"),
              };
          } catch {
            return "content-state-invalid";
          } finally {
            doc.destroy();
          }
        }
        for (const table of tables) {
          const columns = db.prepare(`PRAGMA table_info("${table}")`).all() as {
            name: string;
            pk: number | bigint;
          }[];
          const keys = columns
            .filter(column => Number(column.pk) > 0)
            .sort((a, b) => Number(a.pk) - Number(b.pk))
            .map(column => column.name);
          const rows = db
            .prepare(
              `SELECT ${keys.map(key => `"${key}"`).join(",")} FROM "${table}" WHERE content_id=?`
            )
            .safeIntegers(true)
            .all(id) as Record<string, string | bigint>[];
          for (const row of rows)
            originals.capture(
              { table, key: keys.map(key => row[key]!) },
              "legacy-content-header",
              `content:${id}`
            );
        }
        input.check();
        db.prepare(
          "INSERT INTO contents(id,create_time,update_time,content,count,ref_count)VALUES(?,?,?,?,?,0)"
        ).run(id, births[0], births[0], content, count);
        if (metadata) {
          const contracts = storeContractDictionary(db, metadata.contracts);
          db.prepare(
            "INSERT INTO content_documents(content_id,document_id,format_version,contract_ids,revision,state_established)VALUES(?,?,?,?,?,1)"
          ).run(
            id,
            metadata.documentId,
            INLINE_CONTENT_STORAGE_VERSION,
            contracts,
            metadata.revision
          );
          db.prepare(
            "UPDATE content_document_states SET projection_revision=? WHERE content_id=?"
          ).run(metadata.revision, id);
        }
        input.check();
        return "restored";
      })
      .immediate();
    if (result === "restored") restored.push(id);
    else if (result) unresolved.push({ content: id, code: result });
  }
  return { restored, unresolved };
}

import type Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { RecoveryRowStore } from "@tau/database-replication/recovery-rows";
import { ContentDocumentTable } from "../../modules/tables/content-document";
import {
  fields,
  prepareFields,
  contentAvailable,
  type Row,
  type UpgradeTable,
  type Patch,
} from "./resource-upgrade-fields";
import {
  UpgradeFiles,
  UpgradeIssue,
  type FileWitness,
  type UpgradeSource,
} from "./resource-upgrade-files";

export const tables = Object.keys(fields) as UpgradeTable[];
export interface UpgradeReceipt {
  table: UpgradeTable;
  key: string;
  restored?: boolean;
  before: string;
  after: string;
  record: string;
  blocks: string[];
  columns: string[];
  files: FileWitness[];
}

const primary = (table: UpgradeTable) => (table === "whiteboard_documents" ? "document_id" : "id");
const binding = (table: UpgradeTable, key: string) =>
  table === "whiteboard_documents" ? key : BigInt(key);
function read(db: Database.Database, table: UpgradeTable, key: string) {
  if (!Object.hasOwn(fields, table)) throw new UpgradeIssue("invalid");
  const sql =
    table === "contents"
      ? `SELECT c.*,d.revision,d.document_id,s.state_hash FROM content_snapshots c
        LEFT JOIN content_documents d ON c.id=d.content_id
        LEFT JOIN content_document_states s ON c.id=s.content_id WHERE c.id=?`
      : `SELECT * FROM ${table} WHERE ${primary(table)}=?`;
  const row = db.prepare(sql).safeIntegers().get(binding(table, key)) as Row | undefined;
  if (!row) throw new UpgradeIssue("changed");
  return row;
}

function fingerprint(row: Row) {
  const hash = createHash("sha256");
  for (const [key, value] of Object.entries(row)) {
    const bytes = value instanceof Uint8Array ? value : Buffer.from(String(value));
    hash.update(JSON.stringify([key, typeof value, bytes.length])).update(bytes);
  }
  return hash.digest("hex");
}

function write(db: Database.Database, table: UpgradeTable, key: string, patch: Patch) {
  const columns = Object.keys(patch);
  if (
    !columns.length ||
    columns.some(column => !(fields[table] as readonly string[]).includes(column))
  )
    throw new UpgradeIssue("invalid");
  if (table === "contents") {
    if (typeof patch.content !== "string") throw new UpgradeIssue("invalid");
    const id = Number(key);
    contentAvailable(db, id);
    const stored = ContentDocumentTable.read(db, id);
    if (stored) {
      const count = db.prepare("SELECT count FROM contents WHERE id=?").pluck().get(id);
      ContentDocumentTable.commit(
        db,
        id,
        { ...stored, content: JSON.parse(patch.content) },
        {
          expectedRevision: stored.revision,
          preserveUpdateTime: true,
          count: Number(count),
          history: { actorId: "local", actorName: "本机", source: "本地附件整理" },
        }
      );
      return;
    }
    if (db.prepare("SELECT content IS NULL FROM contents WHERE id=?").pluck().get(id))
      throw new UpgradeIssue("invalid");
  }
  const assignments = columns.map(column => `"${column}"=?`).join(",");
  const result = db
    .prepare(`UPDATE ${table} SET ${assignments} WHERE ${primary(table)}=?`)
    .run(...columns.map(column => patch[column]), binding(table, key));
  if (result.changes !== 1) throw new UpgradeIssue("changed");
}

const archiveTables = new Set<string>([
  ...tables,
  "content_document_blocks",
  "content_documents",
  "content_document_states",
]);
export function upgradeArchive(db: Database.Database, source: string) {
  return new RecoveryRowStore(db, source, archiveTables, "local");
}

export async function prepareRow(source: UpgradeSource, table: UpgradeTable, key: string) {
  const { db } = source;
  const row = read(db, table, key);
  if (
    table !== "whiteboard_documents" &&
    !fields[table].some(field => typeof row[field] === "string" && row[field].includes("resources"))
  )
    return;
  if (table === "contents") contentAvailable(db, Number(key));
  const files = new UpgradeFiles(source);
  const before = fingerprint(row);
  const patch = await prepareFields(db, table, row, files);
  if (!Object.keys(patch).length) return;
  return (archive: RecoveryRowStore, run: string): UpgradeReceipt => {
    files.verify();
    if (fingerprint(read(db, table, key)) !== before) throw new UpgradeIssue("changed");
    const id = binding(table, key);
    const component = `resource-upgrade:${run}:${table}:${key}`;
    const save = (name: string, keys: (string | bigint)[]) =>
      archive.capture({ table: name, key: keys }, "resource-upgrade", component).id;
    const record = save(table, [id]);
    const blocks: string[] = [];
    if (table === "contents") {
      for (const name of ["content_documents", "content_document_states"])
        if (db.prepare(`SELECT 1 FROM ${name} WHERE content_id=?`).get(id)) save(name, [id]);
      if (db.prepare("SELECT content IS NULL FROM contents WHERE id=?").pluck().get(id)) {
        const ids = db
          .prepare(
            "SELECT block_id FROM content_document_blocks WHERE content_id=? ORDER BY position,block_id"
          )
          .pluck()
          .all(id) as string[];
        for (const block of ids) blocks.push(save("content_document_blocks", [id, block]));
      }
    }
    write(db, table, key, patch);
    return {
      table,
      key,
      before,
      after: fingerprint(read(db, table, key)),
      record,
      blocks,
      columns: Object.keys(patch),
      files: files.witnesses,
    };
  };
}

function archivedValue(
  store: RecoveryRowStore,
  id: string,
  table: string,
  column: string,
  component: string
) {
  const { header, values } = store.read(id, 64 * 1024 * 1024);
  if (
    header.table !== table ||
    header.reason !== "resource-upgrade" ||
    header.component !== component ||
    header.source !== store.source
  )
    throw new UpgradeIssue("invalid");
  const value = values[header.columns.findIndex(item => item.name === column)];
  if (table === "pdfs" || table === "ebooks") {
    if (column === "is_local" && value?.type === "integer") return BigInt(value.value);
    if (column === "file_path" && value?.type === "null") return null;
  }
  if (value?.type !== "text") throw new UpgradeIssue("invalid");
  return new TextDecoder(header.encoding, { fatal: true, ignoreBOM: true }).decode(value.bytes);
}

export async function prepareUndo(source: UpgradeSource, receipt: UpgradeReceipt, run: string) {
  const { db } = source;
  const { table, key, after, columns, record, blocks } = receipt;
  const current = () => {
    if (fingerprint(read(db, table, key)) !== after) throw new UpgradeIssue("changed");
    // 旧路径没有跨设备语义，启用复制后不能将它重新发送给其他设备。
    if (db.prepare("SELECT 1 FROM replica_state LIMIT 1").get()) throw new UpgradeIssue("excluded");
  };
  current();
  const files = new UpgradeFiles(source);
  await files.verifyOriginals(receipt.files);
  return (archive: RecoveryRowStore) => {
    files.verify();
    current();
    const component = `resource-upgrade:${run}:${table}:${key}`;
    const patch: Patch = {};
    for (const column of columns) {
      patch[column] =
        table === "contents" && blocks.length
          ? "[" +
            blocks
              .map(id =>
                archivedValue(archive, id, "content_document_blocks", "content", component)
              )
              .join(",") +
            "]"
          : archivedValue(archive, record, table, column, component);
    }
    write(db, table, key, patch);
  };
}

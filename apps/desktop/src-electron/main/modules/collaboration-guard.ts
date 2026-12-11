import type Database from "better-sqlite3";

export interface StoredCollaborationBinding {
  content_id: number;
  content_created_at: number;
  server_url: string;
  document_id: string;
  source_type?: string;
  source_id?: number;
  source_title?: string;
}

const bindingReads = new WeakMap<
  Database.Database,
  { table: Database.Statement; binding?: Database.Statement }
>();

export function findCollaborationBinding(
  db: Database.Database,
  contentId: number
): StoredCollaborationBinding | undefined {
  let reads = bindingReads.get(db);
  if (!reads) {
    reads = {
      table: db.prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='collaboration_bindings'"
      ),
    };
    bindingReads.set(db, reads);
  }
  if (!reads.table.get()) return undefined;
  reads.binding ??= db
    .prepare("SELECT * FROM collaboration_bindings WHERE content_id=?")
    .safeIntegers(false);
  return reads.binding.get(contentId) as StoredCollaborationBinding | undefined;
}

export function assertContentIsLocal(db: Database.Database, contentId: number) {
  if (findCollaborationBinding(db, contentId))
    throw new Error(
      "COLLABORATION_WRITE_REQUIRED: 这段内容正在协作，请通过协作编辑器修改，或先结束共享"
    );
}

import type Database from "better-sqlite3";
import { indexCacheRecoveryPage } from "@tau/collaboration";
import target from "@tau/db-schema/schema/collaboration-recovery-target.sql?raw";
import { SqliteCacheRecovery } from "../collaboration/cache-recovery-store";
import { ContentIdentityTable } from "../tables/content-identity";
import type { CollaborationLocalStore } from "../collaboration/local-store";

export class ClosedCacheRecoveryDiscovery {
  private after = "";
  private readonly cursors = new WeakMap<Database.Database, string>();
  constructor(private readonly store: CollaborationLocalStore) {}

  async index(check: () => void) {
    const page = await indexCacheRecoveryPage(
      new SqliteCacheRecovery(this.store.db),
      this.after,
      4,
      check
    );
    this.after = page.hasMore ? page.after : "";
  }

  page(db: Database.Database) {
    const source = ContentIdentityTable.library(db)?.sourceId,
      after = this.cursors.get(db) ?? "";
    if (!source) return [];
    const rows = this.store.db
      .prepare(`SELECT s.record_id,s.document_id,s.created_at
      FROM cache_recovery_sources s JOIN cache_recovery_batches b ON b.id=s.batch_id
      WHERE s.library_source_id=? AND s.record_id>? AND b.status='pending' AND b.scope_kind='document'
      ORDER BY s.record_id LIMIT 5`)
      .all(source, after) as { record_id: string; document_id: string; created_at: number }[];
    const hasMore = rows.length > 4;
    rows.length = Math.min(rows.length, 4);
    const ids = new Set<number>(),
      resolve = db.prepare(target);
    for (const row of rows) {
      const found = resolve.get(row.document_id, row.created_at, source) as
        | { id: number }
        | undefined;
      if (found && Number.isSafeInteger(found.id) && found.id > 0) ids.add(found.id);
    }
    this.cursors.set(db, hasMore ? (rows.at(-1)?.record_id ?? after) : "");
    return [...ids];
  }
}

import type Database from "better-sqlite3";
import { indexCacheRecoveryPage } from "@tau/collaboration";
import target from "@tau/db-schema/schema/collaboration-recovery-target.sql?raw";
import { SqliteCacheRecovery } from "../collaboration/cache-recovery-store";
import { ContentIdentityTable } from "@tau/database-replication/main/entity-identities";
import type { CollaborationLocalStore } from "../collaboration/local-store";
import type { ContentPreparationResult } from "./prepare";

interface Retry {
  retryAt: number;
  delay: number;
}

function backoff(previous?: Retry): Retry {
  const delay = Math.min(300_000, previous?.delay ? previous.delay * 2 : 5000);
  return { retryAt: Date.now() + delay, delay };
}

interface Checkpoint {
  revision: string;
  stateHash: string | null;
}

interface RecoveryTarget extends Checkpoint {
  contentId: number;
  records: string[];
}

export class ClosedCacheRecoveryDiscovery {
  private after = "";
  private readonly indexRetries = new Map<string, Retry>();
  private readonly cursors = new WeakMap<Database.Database, string>();
  // pending 还保护历史与资源。只在当前连接记住已检查的原件和正文检查点。
  private readonly attempts = new WeakMap<Database.Database, Map<string, Checkpoint & Retry>>();
  constructor(private readonly store: CollaborationLocalStore) {}

  async index(check: () => void) {
    const port = new SqliteCacheRecovery(this.store.db);
    const page = await indexCacheRecoveryPage(
      {
        parts: (material, after) => port.parts(material, after),
        unindexed: async (after, limit) => {
          const rows = await port.unindexed(after, limit);
          // 跳过暂时不可读的原件时仍按原页推进，不能挡住后续健康资料。
          const entries = rows.entries.filter(({ id }) => {
            const previous = this.indexRetries.get(id);
            if (previous && Date.now() < previous.retryAt) return false;
            this.indexRetries.set(id, backoff(previous));
            return true;
          });
          return { ...rows, entries };
        },
        index: async (material, source) => {
          await port.index(material, source);
          this.indexRetries.delete(material.id);
        },
      },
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
      WHERE s.library_source_id=? AND s.record_id>? AND b.status='pending'
      ORDER BY s.record_id LIMIT 5`)
      .all(source, after) as { record_id: string; document_id: string; created_at: number }[];
    const hasMore = rows.length > 4;
    rows.length = Math.min(rows.length, 4);
    const targets = new Map<number, RecoveryTarget>(),
      attempts = this.attempts.get(db),
      resolve = db.prepare(target),
      checkpoint = db.prepare(`SELECT d.revision,s.state_hash AS stateHash FROM content_documents d
        LEFT JOIN content_document_states s USING(content_id) WHERE d.content_id=?`);
    for (const row of rows) {
      const found = resolve.get(row.document_id, row.created_at, source) as
        | { id: number }
        | undefined;
      if (!found || !Number.isSafeInteger(found.id) || found.id <= 0) continue;
      const head = checkpoint.get(found.id) as Checkpoint;
      const previous = attempts?.get(row.record_id);
      if (
        previous &&
        previous.revision === head.revision &&
        previous.stateHash === head.stateHash &&
        Date.now() < previous.retryAt
      )
        continue;
      const item = targets.get(found.id) ?? { contentId: found.id, records: [], ...head };
      item.records.push(row.record_id);
      targets.set(found.id, item);
    }
    this.cursors.set(db, hasMore ? (rows.at(-1)?.record_id ?? after) : "");
    return [...targets.values()];
  }

  finish(db: Database.Database, item: RecoveryTarget, result?: ContentPreparationResult) {
    let attempts = this.attempts.get(db);
    if (!attempts) {
      attempts = new Map();
      this.attempts.set(db, attempts);
    }
    const prepared = result?.status === "prepared" && !result.pending ? result : undefined;
    const adopted = this.store.db.prepare(`SELECT 1 FROM cache_recovery_adoption_materials m
      JOIN cache_recovery_adoptions a ON a.id=m.adoption_id
      JOIN cache_recovery_sources s ON s.batch_id=a.batch_id AND s.source_key=a.source_key
      WHERE s.record_id=? AND m.record_id=s.record_id LIMIT 1`);
    for (const record of item.records) {
      if (prepared && adopted.get(record)) {
        attempts.set(record, {
          revision: prepared.revision,
          stateHash: prepared.stateHash,
          retryAt: Infinity,
          delay: 0,
        });
      } else {
        attempts.set(record, {
          revision: item.revision,
          stateHash: item.stateHash,
          ...backoff(attempts.get(record)),
        });
      }
    }
  }
}

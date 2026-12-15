import type Database from "better-sqlite3";
import policy from "@tau/db-schema/document-history-policy.json";
import immutableSql from "@tau/db-schema/src/history-archive/immutable.sql?raw";
import retireSql from "@tau/db-schema/src/history-archive/retire.sql?raw";
import requiredSql from "@tau/db-schema/src/history-archive/required.sql?raw";
import pruneSql from "@tau/db-schema/src/history-archive/prune.sql?raw";
import hydrateSql from "@tau/db-schema/src/history-archive/hydrate.sql?raw";
import replicaRetireSql from "@tau/db-schema/src/history-archive/replica-retire.sql?raw";
import nextSql from "@tau/db-schema/src/history-archive/retention-next.sql?raw";
import { warnThrottled } from "../../utils/throttled-log";
import { replicaWriteTask } from "../database-replication/write-diagnostics";

// Called inside the archive transaction, while native payload views are still available.
export function hydrateHistoryDependencies(db: Database.Database, document: string): void {
  db.prepare(requiredSql + hydrateSql).run({ document });
}

export function retainDocumentHistory(db: Database.Database, document: string, legacy = false) {
  if (legacy || db.prepare(immutableSql).pluck().get({ document }))
    return {
      retired: db.prepare(replicaRetireSql).run({ document, keep: policy.retainedRecords }).changes,
      pruned: 0,
    };
  const retired = db.prepare(retireSql).run({ document, keep: policy.retainedRecords }).changes;
  const missing = db
    .prepare(
      requiredSql +
        `SELECT 1 FROM content_history_versions
    WHERE document_id=@document AND state IS NULL AND version_key IN (SELECT version_key FROM needed) LIMIT 1`
    )
    .get({ document });
  if (missing) throw new Error("历史版本缺少必要依赖，已停止历史清理");
  const pruned = db.prepare(requiredSql + pruneSql).run({ document }).changes;
  return { retired, pruned };
}

export function retainLibraryHistory(db: Database.Database) {
  if (!db.open || db.readonly || db.inTransaction) return { deferred: true, processed: false };
  const timeout = db.pragma("busy_timeout", { simple: true }) as number;
  db.pragma("busy_timeout=0");
  try {
    return db
      .transaction(() => {
        const row = db.prepare(nextSql).get({ keep: policy.retainedRecords }) as
          | { document_id: string }
          | undefined;
        if (!row) return { deferred: false, processed: false };
        return { deferred: false, processed: true, ...retainDocumentHistory(db, row.document_id) };
      })
      .immediate();
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      typeof error.code === "string" &&
      /^(SQLITE_BUSY|SQLITE_LOCKED)/.test(error.code)
    )
      return { deferred: true, processed: false };
    throw error;
  } finally {
    if (db.open) db.pragma(`busy_timeout=${timeout}`);
  }
}

const pending = new Set<Database.Database>();
let scheduled = false;

function drain() {
  if (scheduled || !pending.size) return;
  scheduled = true;
  setImmediate(() => {
    const db = pending.values().next().value;
    if (db) {
      pending.delete(db);
      try {
        const result = replicaWriteTask.run("history-retention", () => retainLibraryHistory(db));
        if (result.processed) pending.add(db);
      } catch (error) {
        warnThrottled("history-retention", "[history] 历史条数清理未完成，事务已回滚", error);
      }
    }
    scheduled = false;
    drain();
  });
}

export function requestHistoryRetention(db: Database.Database): void {
  if (!db.open) return;
  pending.add(db);
  drain();
}

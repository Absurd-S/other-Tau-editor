import type Database from "better-sqlite3";
import SETTLE_SQL from "@tau/db-schema/src/operation-counts/settle.sql?raw";
import PRUNE_BUCKETS_SQL from "@tau/db-schema/src/operation-counts/prune-buckets.sql?raw";
import PRUNE_SQL from "@tau/db-schema/src/operation-counts/prune.sql?raw";
import STATUS_SQL from "@tau/db-schema/src/operation-counts/status.sql?raw";
import RECORD_PRUNED_SQL from "@tau/db-schema/src/operation-counts/record-pruned.sql?raw";

export function settleOperationDailyCounts(
  db: Database.Database,
  { now = Date.now(), prune = false }: { now?: number; prune?: boolean } = {}
): void {
  const status = db.prepare(STATUS_SQL).get(now) as {
    pending: number | bigint;
    prune_due: number | bigint;
  };
  const shouldPrune = prune && Boolean(status.prune_due);
  if (!shouldPrune && !status.pending) return;
  if (db.prepare("SELECT 1 FROM replica_install_context WHERE id='main' AND active<>0").get())
    throw new Error("活动统计不能在同步回放中结算");
  db.transaction(() => {
    db.prepare(SETTLE_SQL).run(now);
    db.prepare("UPDATE operation_daily_local_buckets SET pending=0 WHERE pending=1").run();
    if (shouldPrune) {
      db.prepare(PRUNE_SQL).run(now);
      db.prepare(PRUNE_BUCKETS_SQL).run(now);
      db.prepare(RECORD_PRUNED_SQL).run(now);
    }
  })();
}

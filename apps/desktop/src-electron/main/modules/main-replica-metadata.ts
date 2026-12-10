import { initializeReplicaMetadata } from "@tau/database-replication/metadata-maintenance";
import type Database from "better-sqlite3";

/** 从未启用同步的旧用户库只重建空的私有表，业务原件由主库升级保留。 */
export function prepareReplicaMetadata(db: Database.Database): void {
  if (!db.inTransaction) throw new Error("复制元数据准备需要开库事务");
  initializeReplicaMetadata(db);
}

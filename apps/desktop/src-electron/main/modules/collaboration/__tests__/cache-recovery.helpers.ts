import type Database from "better-sqlite3";
import { decodeRecoveryRecord } from "@tau/db-schema/recovery";

export function readCacheRecoveryPackets(db: Database.Database, table: string) {
  const records = db
    .prepare("SELECT id FROM recovery_records WHERE table_name=? ORDER BY id")
    .all(table) as { id: string }[];
  return records.map(({ id }) => {
    const parts = db
      .prepare("SELECT data FROM recovery_record_parts WHERE record_id=? ORDER BY part_index")
      .pluck()
      .all(id) as Buffer[];
    const packet = decodeRecoveryRecord(Buffer.concat(parts));
    return Object.fromEntries(
      packet.header.columns.map((column, index) => [column.name, packet.values[index]])
    );
  });
}

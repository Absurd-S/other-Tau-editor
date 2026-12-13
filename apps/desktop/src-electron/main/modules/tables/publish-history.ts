import { singleQueryCommand, batchDatabaseCommand } from "../database-command";
import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import { IPublishHistory, PublishContentType } from "@/types/publish";

const historyKey = (filePath: string, destination?: string) =>
  destination
    ? JSON.stringify([
        "tau-publish@1",
        createHash("sha256").update(destination).digest("hex"),
        filePath,
      ])
    : filePath;
const historyPath = (value: string): { filePath: string; target?: string } => {
  try {
    const parsed: unknown = JSON.parse(value);
    if (
      Array.isArray(parsed) &&
      parsed.length === 3 &&
      parsed[0] === "tau-publish@1" &&
      typeof parsed[1] === "string" &&
      /^[a-f0-9]{64}$/.test(parsed[1]) &&
      typeof parsed[2] === "string"
    )
      return { filePath: parsed[2], target: parsed[1] };
  } catch {
    return { filePath: value };
  }
  return { filePath: value };
};
export default class PublishHistoryTable {
  static getListenEvents() {
    return {
      "get-publish-history": singleQueryCommand(this.getAll.bind(this)),
      "get-publish-history-by-path": singleQueryCommand(this.getByPath.bind(this)),
      "upsert-publish-history": this.upsert.bind(this),
      "delete-publish-history": this.delete.bind(this),
      "delete-publish-history-by-paths": this.deleteByPaths.bind(this),
      "clear-publish-history": this.clearAll.bind(this),
      "batch-upsert-publish-history": batchDatabaseCommand(
        (items: Parameters<typeof PublishHistoryTable.batchUpsert>[1]) => items.length,
        this.batchUpsert.bind(this)
      ),
    };
  }
  static parseRow(row: Record<string, unknown>): IPublishHistory {
    return {
      id: row.id as number,
      ...historyPath(row.file_path as string),
      contentHash: row.content_hash as string,
      sourceType: typeof row.source_type === "string" ? row.source_type : null,
      // 无映射的历史来源保留为空，不按当前同号对象改绑
      sourceId: (row.source_id ?? null) as number | null,
      publishTime: row.publish_time as number,
    };
  }

  static getAll(db: Database.Database): IPublishHistory[] {
    const stmt = db.prepare(`
      SELECT * FROM publish_history 
      ORDER BY publish_time DESC
    `);
    const rows = stmt.all() as Record<string, unknown>[];
    return rows.map(row => this.parseRow(row));
  }

  static getByPath(
    db: Database.Database,
    filePath: string,
    destination?: string
  ): IPublishHistory | null {
    const stmt = db.prepare(`
      SELECT * FROM publish_history 
      WHERE file_path = ?
    `);
    const row = stmt.get(historyKey(filePath, destination)) as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.parseRow(row);
  }

  static upsert(
    db: Database.Database,
    data: {
      filePath: string;
      contentHash: string;
      sourceType?: PublishContentType;
      sourceId?: number;
      destination?: string;
    }
  ): IPublishHistory {
    const { filePath, contentHash, sourceType, sourceId } = data;
    const now = Date.now();

    const stmt = db.prepare(`
      INSERT INTO publish_history (file_path, content_hash, source_type, source_id, publish_time)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(file_path) DO UPDATE SET
        content_hash = excluded.content_hash,
        source_type = excluded.source_type,
        source_id = excluded.source_id,
        publish_time = excluded.publish_time
    `);
    stmt.run(
      historyKey(filePath, data.destination),
      contentHash,
      sourceType || null,
      sourceId || null,
      now
    );

    const selectStmt = db.prepare(`
      SELECT * FROM publish_history 
      WHERE file_path = ?
    `);
    const row = selectStmt.get(historyKey(filePath, data.destination)) as Record<string, unknown>;
    return this.parseRow(row);
  }

  static batchUpsert(
    db: Database.Database,
    items: Array<{
      filePath: string;
      contentHash: string;
      sourceType?: PublishContentType;
      sourceId?: number;
      destination?: string;
    }>,
    now = Date.now()
  ): void {
    const stmt = db.prepare(`
      INSERT INTO publish_history (file_path, content_hash, source_type, source_id, publish_time)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(file_path) DO UPDATE SET
        content_hash = excluded.content_hash,
        source_type = excluded.source_type,
        source_id = excluded.source_id,
        publish_time = excluded.publish_time
    `);

    const transaction = db.transaction(() => {
      for (const item of items) {
        const { filePath, contentHash, sourceType, sourceId } = item;
        stmt.run(
          historyKey(filePath, item.destination),
          contentHash,
          sourceType || null,
          sourceId || null,
          now
        );
      }
    });

    transaction();
  }

  static delete(db: Database.Database, filePath: string, destination?: string): boolean {
    const stmt = db.prepare(`
      DELETE FROM publish_history 
      WHERE file_path = ?
    `);
    const result = stmt.run(historyKey(filePath, destination));
    return result.changes > 0;
  }

  static deleteByPaths(db: Database.Database, filePaths: string[], destination?: string): number {
    if (filePaths.length === 0) return 0;

    const placeholders = filePaths.map(() => "?").join(",");
    const stmt = db.prepare(`
      DELETE FROM publish_history 
      WHERE file_path IN (${placeholders})
    `);
    const result = stmt.run(...filePaths.map(file => historyKey(file, destination)));
    return result.changes;
  }

  static clearAll(db: Database.Database): void {
    db.exec("DELETE FROM publish_history");
  }
}

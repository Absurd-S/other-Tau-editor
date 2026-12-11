import Database from "better-sqlite3";
import { Operation } from "@/types";
import dayjs from "dayjs";
import { emitOperationRecorded } from "../operation-events";
import type { SqliteRow } from "../../types/table";
import { settleOperationDailyCounts } from "@tau/database-replication/main/operation-counts";

type ParsedOperation = Operation & {
  operationTime: number;
  operationId: number;
  operationContentType: string;
  operationAction: string;
};

export default class OperationTable {
  static getListenEvents() {
    return {
      "create-operation": this.createOperation.bind(this),
      "get-operation-daily-counts": this.getOperationDailyCounts.bind(this),
      "analyze-operations": this.analyzeOperations.bind(this),
    };
  }

  static parseOperation(operation: SqliteRow): ParsedOperation {
    return {
      ...operation,
      operationTime: operation.operation_time as number,
      operationId: operation.operation_id as number,
      operationContentType: operation.operation_content_type as string,
      operationAction: operation.operation_action as string,
    } as ParsedOperation;
  }

  static createOperation(db: Database.Database, operation: Omit<Operation, "id">): Operation {
    const { operation_time, operation_id, operation_content_type, operation_action } = operation;
    const stmt = db.prepare(`
      INSERT INTO operation (operation_time, operation_id, operation_content_type, operation_action)
      VALUES (?, ?, ?, ?)
    `);
    const res = stmt.run(operation_time, operation_id, operation_content_type, operation_action);
    emitOperationRecorded(
      db,
      operation_content_type,
      operation_action,
      operation_id,
      operation_time
    );
    return this.getOperationById(db, Number(res.lastInsertRowid));
  }

  static getOperationById(db: Database.Database, id: number): Operation {
    const stmt = db.prepare("SELECT * FROM operation WHERE id = ?");
    const operation = stmt.get(id) as SqliteRow;
    return this.parseOperation(operation);
  }

  static getOperationDailyCounts(
    db: Database.Database,
    year: number
  ): Array<{ time: string; count: number }> {
    if (!Number.isInteger(year) || year < 100 || year > 9998) throw new Error("无效的统计年份");
    settleOperationDailyCounts(db);
    const rows = db
      .prepare(`SELECT date AS time,SUM(count) AS count
      FROM operation_daily_actor_counts WHERE date>=? AND date<?
      GROUP BY date HAVING SUM(count)>0 ORDER BY date DESC`)
      .all(
        `${String(year).padStart(4, "0")}-01-01`,
        `${String(year + 1).padStart(4, "0")}-01-01`
      ) as Array<{ time: string; count: number | bigint }>;
    return rows.map(({ time, count }) => {
      const value = Number(count);
      if (!Number.isSafeInteger(value) || value < 0) throw new Error("活动统计数量不能安全读取");
      return { time, count: value };
    });
  }

  static insertOperation(
    db: Database.Database,
    operationContentType: string,
    operationAction: string,
    operationId: number | bigint,
    operationTime: number,
    subject?: string
  ) {
    const stmt = db.prepare(
      `INSERT INTO operation (operation_content_type, operation_action, operation_id, operation_time, subject) VALUES (?, ?, ?, ?, ?)`
    );
    stmt.run(operationContentType, operationAction, operationId, operationTime, subject ?? null);
    emitOperationRecorded(
      db,
      operationContentType,
      operationAction,
      Number(operationId),
      operationTime
    );
  }

  // 批量日期查询
  static getOperationsByDates(
    db: Database.Database,
    dates: string[],
    contentType: string
  ): Record<string, Operation[]> {
    if (dates.length === 0) return {};

    const placeholders = dates.map(() => "?").join(",");
    const stmt = db.prepare(`
      SELECT * FROM operation
      WHERE operation_content_type = ?
      AND date(operation_time/1000, 'unixepoch') IN (${placeholders})
      ORDER BY operation_time ASC
    `);

    const operations = stmt.all(contentType, ...dates) as SqliteRow[];
    const result: Record<string, Operation[]> = {};

    operations.forEach(op => {
      const parsed = this.parseOperation(op);
      const date = dayjs(parsed.operationTime).format("YYYY-MM-DD");
      if (!result[date]) {
        result[date] = [];
      }
      result[date].push(parsed);
    });

    return result;
  }

  // 范围查询
  static getOperationsByDateRange(
    db: Database.Database,
    startDate: string,
    endDate: string,
    contentType: string
  ): Record<string, Operation[]> {
    const startTimestamp = dayjs(startDate).valueOf();
    const endTimestamp = dayjs(endDate).endOf("day").valueOf();

    const stmt = db.prepare(`
      SELECT * FROM operation
      WHERE operation_content_type = ?
      AND operation_time >= ?
      AND operation_time <= ?
      ORDER BY operation_time ASC
    `);

    const operations = stmt.all(contentType, startTimestamp, endTimestamp) as SqliteRow[];
    const result: Record<string, Operation[]> = {};

    operations.forEach(op => {
      const parsed = this.parseOperation(op);
      const date = dayjs(parsed.operationTime).format("YYYY-MM-DD");
      if (!result[date]) {
        result[date] = [];
      }
      result[date].push(parsed);
    });

    return result;
  }

  // 详细操作分析
  static analyzeOperations(
    db: Database.Database,
    params: {
      dates?: string[];
      startDate?: string;
      endDate?: string;
      contentType: string;
    }
  ): Record<string, unknown> {
    let operationsByDate: Record<string, Operation[]>;

    if (params.dates && params.dates.length > 0) {
      operationsByDate = this.getOperationsByDates(db, params.dates, params.contentType);
    } else if (params.startDate && params.endDate) {
      operationsByDate = this.getOperationsByDateRange(
        db,
        params.startDate,
        params.endDate,
        params.contentType
      );
    } else {
      return {};
    }

    const result: Record<string, unknown> = {};

    Object.keys(operationsByDate).forEach(date => {
      const operations = operationsByDate[date];
      const created: number[] = [];
      const deleted: number[] = [];
      const updateOps: Operation[] = [];

      operations.forEach(op => {
        const subject =
          typeof op.subject === "string"
            ? (JSON.parse(op.subject) as { kind?: string; target?: unknown })
            : null;
        if (subject && subject.kind !== "entity") return;
        const value = subject?.target ?? op.operation_id;
        if (value == null || value === "") return;
        const target = Number(value);
        if (!Number.isSafeInteger(target) || target === 0) return;
        if (op.operation_action === "insert") {
          created.push(target);
        } else if (op.operation_action === "delete") {
          deleted.push(target);
        } else if (op.operation_action === "update") {
          updateOps.push({ ...op, operation_id: target });
        }
      });

      // 合并连续的编辑操作
      const editSessions = this.mergeEditSessions(updateOps);

      result[date] = {
        date,
        created,
        edited: editSessions,
        deleted,
      };
    });

    return result;
  }

  // 辅助方法：合并编辑会话
  private static mergeEditSessions(operations: Operation[]): Array<{
    id: number;
    periods: Array<{
      startTime: string;
      endTime: string;
      durationSeconds: number;
    }>;
  }> {
    if (operations.length === 0) return [];

    // 按 operation_id 分组
    const grouped = new Map<number, Operation[]>();
    operations.forEach(op => {
      const list = grouped.get(op.operation_id);
      if (list) list.push(op);
      else grouped.set(op.operation_id, [op]);
    });

    const result: Array<{
      id: number;
      periods: Array<{
        startTime: string;
        endTime: string;
        durationSeconds: number;
      }>;
    }> = [];

    grouped.forEach((ops, id) => {
      // 按时间排序
      ops.sort((a, b) => a.operation_time - b.operation_time);

      const periods: Array<{
        startTime: string;
        endTime: string;
        durationSeconds: number;
      }> = [];
      let currentSession: { start: number; end: number } | null = null;
      const threshold = 3 * 60 * 1000; // 3 分钟

      ops.forEach(op => {
        if (!currentSession) {
          currentSession = { start: op.operation_time, end: op.operation_time };
        } else if (op.operation_time - currentSession.end < threshold) {
          // 扩展当前会话
          currentSession.end = op.operation_time;
        } else {
          // 保存当前会话，开始新会话
          periods.push({
            startTime: dayjs(currentSession.start).format("YYYY-MM-DD HH:mm:ss"),
            endTime: dayjs(currentSession.end).format("YYYY-MM-DD HH:mm:ss"),
            durationSeconds: Math.floor((currentSession.end - currentSession.start) / 1000),
          });
          currentSession = { start: op.operation_time, end: op.operation_time };
        }
      });

      // 添加最后一个会话
      if (currentSession) {
        const session = currentSession as { start: number; end: number };
        periods.push({
          startTime: dayjs(session.start).format("YYYY-MM-DD HH:mm:ss"),
          endTime: dayjs(session.end).format("YYYY-MM-DD HH:mm:ss"),
          durationSeconds: Math.floor((session.end - session.start) / 1000),
        });
      }

      if (periods.length > 0) {
        result.push({ id, periods });
      }
    });

    return result;
  }
}

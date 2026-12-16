/**
 * 批量导入记录（本机持久化，按数据库区分）：设置「导入与导出」列出并可整批撤销。
 * 只记身份与概况，不存正文；撤销逻辑在 services/batch-import。
 */

import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { ImportIssue, ImportTarget } from "@tau/content-import";

export interface ImportRecord {
  importerId?: string;
  existingProjectId?: number;
  runId?: string;
  sourceId?: string;
  id: string;
  database: string;
  at: number;
  sourceName: string;
  sourcePath: string;
  target: ImportTarget;
  projectId?: number;
  projectTitle?: string;
  firstDiaryDate?: string;
  /** 文章或卡片 id */
  entityIds: number[];
  /** CSV 建出的数据库 id（旧记录缺省） */
  databaseIds?: number[];
  docCount: number;
  assetCount: number;
  linkCount: number;
  warnings: string[];
  /** 结构化提醒（旧记录缺省，按 warnings 显示） */
  issues?: ImportIssue[];
  stopped?: "canceled" | "failed";
  /** 撤销后仍未删除的项数；缺省表示未撤销过或已全部撤销 */
  undoRemaining?: number;
}

export function libraryImportRecords(
  records: ImportRecord[],
  database: string,
  sourceId?: string | null
) {
  return sourceId
    ? records.filter(record => record.database === database && record.sourceId === sourceId)
    : [];
}

const MAX_RECORDS = 30;
const MAX_WARNINGS = 200;

interface ImportHistoryStore {
  records: ImportRecord[];
  add: (record: ImportRecord) => void;
  remove: (id: string) => void;
  update: (id: string, patch: Partial<ImportRecord>) => void;
}

export const useImportHistoryStore = create<ImportHistoryStore>()(
  persist(
    set => ({
      records: [],
      add: record =>
        set(state => {
          let retained = 0;
          const previous = state.records.filter(current => {
            if (current.id === record.id) return false;
            if (current.sourceId !== record.sourceId || current.database !== record.database)
              return true;
            return ++retained < MAX_RECORDS;
          });
          return {
            records: [
              {
                ...record,
                warnings: record.warnings.slice(0, MAX_WARNINGS),
                issues: record.issues?.slice(0, MAX_WARNINGS),
              },
              ...previous,
            ],
          };
        }),
      remove: id => set(state => ({ records: state.records.filter(r => r.id !== id) })),
      update: (id, patch) =>
        set(state => ({
          records: state.records.map(r => (r.id === id ? { ...r, ...patch } : r)),
        })),
    }),
    { name: "tau-import-history" }
  )
);

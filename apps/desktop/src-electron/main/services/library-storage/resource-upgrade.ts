import { randomUUID } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import type Database from "better-sqlite3";
import type {
  ResourceIssue,
  ResourceUpgradeAction,
  ResourceUpgradeStatus,
} from "@/commands/contracts/library-storage";
import { mainReplicaMaterial } from "@tau/database-replication/main/registration";
import {
  prepareReplicaWrite,
  replicaDatabaseProfile,
} from "../../modules/database-replication/managed";
import { UpgradeIssue, type UpgradeSource } from "./resource-upgrade-files";
import {
  prepareRow,
  prepareUndo,
  tables,
  upgradeArchive,
  type UpgradeReceipt,
} from "./resource-upgrade-rows";

interface Progress extends ResourceUpgradeStatus {
  table: number;
  after: string | null;
  undoRun: string;
  undoCount: number;
}
const prefix = "library-resource-upgrade:v1:";
function initial(): Progress {
  return {
    run: "",
    mode: "upgrade",
    phase: "idle",
    table: 0,
    after: null,
    checked: 0,
    changed: 0,
    issues: { missing: 0, invalid: 0, changed: 0, excluded: 0, busy: 0 },
    examples: [],
    canUndo: false,
    undoRun: "",
    undoCount: 0,
  };
}

const read = (db: Database.Database, key: string) =>
  db.prepare("SELECT value FROM migration_meta WHERE key=?").pluck().get(key) as string | undefined;
function save(db: Database.Database, key: string, value: unknown) {
  db.prepare(
    "INSERT INTO migration_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
  ).run(key, JSON.stringify(value));
}

function problem(error: unknown): ResourceIssue {
  if (error instanceof UpgradeIssue) return error.reason;
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === "ENOENT" || code === "ENOTDIR") return "missing";
  if (code?.startsWith("SQLITE_") || code === "ENOSPC" || code === "EIO") throw error;
  return "invalid";
}

const active = new WeakMap<Database.Database, AbortController>();
const pageSize = 32;

/** 每次 IPC 只推进一页。窗口关闭后不再调度，重开直接读取最后一次提交的位置。 */
export async function resourceUpgrade(
  source: UpgradeSource,
  action: ResourceUpgradeAction,
  run: string
): Promise<ResourceUpgradeStatus> {
  const { db } = source;
  source.check();
  const identity = db.prepare("SELECT source_id FROM library_identity WHERE id=1").pluck().get();
  if (typeof identity !== "string" || !identity) throw new Error("资料库身份尚未建立");
  const key = prefix + identity;
  let saved = read(db, key);
  let state: Progress = saved ? JSON.parse(saved) : initial();
  const result = (): ResourceUpgradeStatus => {
    const { mode, phase, changed, checked, issues, examples, canUndo, run } = state;
    return { mode, phase, changed, checked, issues, examples, canUndo, run };
  };
  if (action === "status") {
    if (state.phase === "running" && !active.has(db)) state.phase = "paused";
    return result();
  }
  if (run !== state.run) throw new Error("附件整理进度已变化，请重新打开设置");
  const check = () => {
    source.check();
    if (
      db.prepare("SELECT source_id FROM library_identity WHERE id=1").pluck().get() !== identity ||
      read(db, key) !== saved
    )
      throw new Error("整理期间资料库或进度已变化");
  };
  const issues = new Map<string, { table: string; id: string; reason: ResourceIssue }>();
  const checkpoint = () => {
    for (const [issueKey, issue] of issues) save(db, issueKey, issue);
    issues.clear();
    save(db, key, state);
    saved = JSON.stringify(state);
  };
  if (action === "pause") {
    active.get(db)?.abort();
    if (state.phase === "running") {
      state.phase = "paused";
      db.transaction(() => {
        check();
        checkpoint();
      })();
    }
    return result();
  }
  await prepareReplicaWrite(db);
  check();
  if (active.has(db)) throw new Error("本库正在整理附件");
  if (db.prepare("SELECT 1 FROM replica_state LIMIT 1").get()) {
    if (!replicaDatabaseProfile(db)) throw new Error("复制连接尚未就绪，请稍后重试");
  } else if (mainReplicaMaterial(db, { allowEmptyReferenceLayout: true }))
    throw new Error("存在待确认的复制材料，请先完成同步");
  if (action === "start" || action === "undo") {
    if (action === "undo" && (!state.canUndo || state.phase !== "done"))
      throw new Error("没有可以撤销的整理记录");
    if (action === "undo" || state.phase === "done" || state.phase === "idle") {
      const { undoRun, undoCount, canUndo } = state;
      state = {
        ...initial(),
        undoRun,
        undoCount,
        canUndo,
        mode: action === "undo" ? "undo" : "upgrade",
        run: randomUUID(),
      };
    }
    state.phase = "running";
    db.transaction(() => {
      check();
      checkpoint();
    })();
    return result();
  }
  if (action !== "next" || state.phase !== "running") return result();
  const changedBefore = state.changed;
  const controller = new AbortController();

  const current = () => {
    controller.signal.throwIfAborted();
    source.check();
  };
  const scoped = { ...source, check: current };
  const archive = upgradeArchive(db, identity);
  active.set(db, controller);
  const receiptKey = (index: number) => key + ":" + state.undoRun + ":" + index;
  const issue = (reason: ResourceIssue, table: string, id: string) => {
    state.issues[reason]++;
    issues.set(key + ":issue:" + state.run + ":" + table + ":" + id, { table, id, reason });
    if (state.examples.filter(item => item.reason === reason).length < 3)
      state.examples.push({ table, key: id, reason });
  };
  try {
    if (state.mode === "undo") {
      for (let i = 0; i < pageSize && state.checked < state.undoCount; i++) {
        current();
        const index = state.undoCount - state.checked;
        const receipt: UpgradeReceipt = JSON.parse(read(db, receiptKey(index)) ?? "null");
        if (!receipt || !tables.includes(receipt.table)) throw new Error("附件恢复记录不完整");
        if (receipt.restored) {
          state.checked++;
          continue;
        }
        try {
          const restore = await prepareUndo(scoped, receipt, state.undoRun);
          db.transaction(() => {
            check();
            restore(archive);
            save(db, receiptKey(index), { ...receipt, restored: true });
            state.changed++;
            state.checked++;
            checkpoint();
          })();
        } catch (error) {
          current();
          issue(problem(error), receipt.table, receipt.key);
          state.checked++;
        }
      }
      if (state.checked === state.undoCount) {
        state.phase = "done";
        state.canUndo = Object.values(state.issues).some(count => count > 0);
      }
    } else {
      const table = tables[state.table];
      if (!table) throw new Error("附件整理位置无效");
      const column = table === "whiteboard_documents" ? "document_id" : "id";
      const rows = db
        .prepare(
          `SELECT rowid AS cursor,${column} AS id FROM ${table} ${state.after === null ? "" : "WHERE rowid>?"} ORDER BY rowid LIMIT ?`
        )
        .safeIntegers()
        .all(...(state.after === null ? [] : [BigInt(state.after)]), pageSize) as {
        cursor: bigint;
        id: bigint | string;
      }[];
      for (const row of rows) {
        await setImmediate();
        current();
        const id = String(row.id);
        try {
          const commit = await prepareRow(scoped, table, id);
          if (commit) {
            db.transaction(() => {
              check();
              const receipt = commit(archive, state.run);
              state.undoRun = state.run;
              state.undoCount = ++state.changed;
              state.canUndo = true;
              save(db, receiptKey(state.changed), receipt);
              state.after = String(row.cursor);
              state.checked++;
              checkpoint();
            })();
            continue;
          }
        } catch (error) {
          current();
          issue(problem(error), table, id);
        }
        state.after = String(row.cursor);
        state.checked++;
      }
      if (rows.length < pageSize) {
        state.table++;
        state.after = null;
        if (state.table === tables.length) state.phase = "done";
      }
    }
    await setImmediate();
    current();
    db.transaction(() => {
      check();
      checkpoint();
    })();
    return result();
  } catch (error) {
    if (!controller.signal.aborted) throw error;
    const paused = read(db, key);
    if (paused) state = JSON.parse(paused);
    return result();
  } finally {
    active.delete(db);
    if (state.changed !== changedBefore && db.open) source.onChange?.();
  }
}

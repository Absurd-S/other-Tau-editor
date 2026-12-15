import { Worker } from "node:worker_threads";
import { join } from "node:path";
import { statSync } from "node:fs";
import { acquireDatabaseSyncLock, assertDatabaseSyncLockOwned } from "@tau/db-schema/sync";
import type {
  SpaceRequest,
  SpaceOptimizationTerminalEvent,
  SpaceOptimizationProgressEvent,
} from "@tau/shared/space-optimization";
import type Database from "better-sqlite3";
import type { DesktopReplicaHost } from "./host";
import { prepareDurableDocuments } from "../durable-document-lifecycle";
import { replicaDatabasePhysicalConnection } from "./managed";
import { inspectSpace } from "./manual-space";

type Context = {
  name: string;
  token: string;
  database: Database.Database;
  host: DesktopReplicaHost;
  check: () => void;
};
type Notify = (e: SpaceOptimizationProgressEvent) => void;
function worker(file: string, control: Int32Array, progress: Notify) {
  return new Promise<SpaceOptimizationTerminalEvent>((resolve, reject) => {
    const { dev, ino } = statSync(file, { bigint: true });
    const thread = new Worker(join(__dirname, "manual-space-worker.js"), {
      workerData: { file, dev, ino, control },
    });
    const fail = () => reject(Error("SPACE_INCOMPLETE"));
    thread.once("error", fail);
    thread.once("exit", fail);
    thread.on("message", event => {
      if (event.progress) progress(event.progress);
      else if (event.result) resolve(event.result);
      else fail();
    });
  });
}
export class ManualSpaceHost {
  private active?: { request: SpaceRequest; control: Int32Array };
  private pending?: { request: SpaceRequest; resume: () => Promise<void> };
  constructor(
    private readonly context: (name: string) => Context,
    private readonly execute = worker
  ) {}
  inspect(name: string, full: boolean) {
    const ctx = this.context(name);
    const info = inspectSpace(replicaDatabasePhysicalConnection(ctx.database), ctx.token, full);
    if (full) info.busy ||= !!this.active || ctx.host.status(ctx.name).phase === "syncing";
    return info;
  }
  stop(request: SpaceRequest) {
    const active = this.active;
    return (
      !!active &&
      active.request.runId === request.runId &&
      active.request.token === request.token &&
      Atomics.compareExchange(active.control, 0, 0, 1) === 0
    );
  }
  async retry(request: SpaceRequest) {
    const ctx = this.context(request.database);
    if (this.active || this.pending?.request.runId !== request.runId || ctx.token !== request.token)
      return false;
    await this.pending.resume();
    ctx.check();
    if (ctx.host.status(ctx.name).phase === "error") return false;
    this.pending = undefined;
    return true;
  }
  get busy() {
    return !!this.active;
  }
  async run(request: SpaceRequest, notify: Notify) {
    const ctx = this.context(request.database);
    if (
      this.active ||
      ctx.token !== request.token ||
      typeof request.runId !== "string" ||
      !request.runId ||
      ctx.host.status(ctx.name).phase === "syncing"
    )
      throw Error("SPACE_BUSY");
    const db = replicaDatabasePhysicalConnection(ctx.database),
      control = new Int32Array(new SharedArrayBuffer(4));
    this.active = { request, control };
    try {
      const drain = await prepareDurableDocuments({
        databaseName: ctx.name,
        reason: "database-sync",
        replace: true,
      });
      try {
        ctx.check();
        const restore = await ctx.host.pauseForOptimization(ctx.name);
        let result: SpaceOptimizationTerminalEvent | undefined;
        let recovered = false;
        try {
          result = await this.runLocked(ctx, db, control, notify);
        } finally {
          const resume = async () => {
            await restore(result?.kind === "completed");
            ctx.check();
          };
          try {
            await resume();
            recovered = ctx.host.status(ctx.name).phase !== "error";
          } catch {
            recovered = false;
          }
          this.pending = recovered ? undefined : { request, resume };
        }
        result.receipt.syncRecoveryConfirmed = recovered;
        return result;
      } finally {
        // 继续使用原有编辑会话，不执行整库下载的视图替换。
        drain.rollback();
      }
    } finally {
      this.active = undefined;
    }
  }
  private async runLocked(
    ctx: Context,
    db: Database.Database,
    control: Int32Array,
    notify: Notify
  ) {
    ctx.check();
    if (db.inTransaction || db.pragma("query_only", { simple: true })) throw Error("SPACE_BUSY");
    const release = acquireDatabaseSyncLock(db.name);
    try {
      db.pragma("query_only=ON");
      try {
        const result = await this.execute(db.name, control, event => {
          try {
            ctx.check();
            assertDatabaseSyncLockOwned(db.name);
            notify(event);
          } catch {
            Atomics.compareExchange(control, 0, 0, 1);
          }
        });
        ctx.check();
        assertDatabaseSyncLockOwned(db.name);
        return result;
      } finally {
        if (db.open) db.pragma("query_only=OFF");
      }
    } finally {
      release();
    }
  }
}

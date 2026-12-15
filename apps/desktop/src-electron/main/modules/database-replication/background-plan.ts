import type { ReplicaStoreOptions } from "@tau/database-replication/store";
import type { TablePolicy } from "@tau/db-schema/replication";
import Database from "better-sqlite3";
import { rm } from "node:fs/promises";
import { ReplicaDriver } from "./driver";
import { backupDesktopRollup } from "./rollup-snapshot";
import { runActivationWorker } from "./activation-worker";

// 只接管工作线程生成的私有事实镜像，避免把整份资料库从线程消息复制回主进程。
export class PlanningMirror extends ReplicaDriver {
  constructor(
    file: string,
    private readonly release: () => Promise<void>
  ) {
    super({}, new Database(file, { fileMustExist: true }));
  }
  override close() {
    try {
      super.close();
    } finally {
      void this.release().catch(() => undefined);
    }
  }
}

export function desktopBackgroundPlan(
  policies: Readonly<Record<string, TablePolicy>>,
  check: () => void,
  signal: AbortSignal,
  reportVerification?: (
    value: import("@tau/database-replication/progress").ReplicaSyncProgress | undefined
  ) => void
): NonNullable<ReplicaStoreOptions["backgroundPlan"]> {
  return async (source, verified, progress) => {
    const started = Date.now();
    const snapshot = await backupDesktopRollup(source, check);
    const mirrorFile = snapshot.file + ".facts";
    const workerStart = Date.now();
    const report = !progress && !verified ? reportVerification : undefined;
    source.diagnostics.emit("plan", "summary", {
      role: "source",
      step: "plan-snapshot",
      durationMs: workerStart - started,
    });
    try {
      const result = await runActivationWorker(
        {
          kind: "plan",
          file: snapshot.file,
          mirrorFile,
          verified,
          configuration: source.configuration,
          profileHash: source.profile.hash,
          policies,
          previousProfiles: source.previousProfiles,
        },
        signal,
        progress ?? report,
        source.diagnostics
      );
      source.diagnostics.emit("plan", "summary", {
        role: "candidate",
        step: "plan-worker",
        durationMs: Date.now() - workerStart,
      });
      check();
      if (!result) throw new Error("REPLICA_PLAN_INVALID: 后台规划未返回核验结果");
      await rm(snapshot.file);
      check();
      source.diagnostics.emit("plan", "summary", {
        role: "candidate",
        mode: "full",
        count: result.events,
        durationMs: Date.now() - started,
      });
      return { result, mirror: new PlanningMirror(mirrorFile, snapshot.close) };
    } catch (error) {
      await snapshot.close();
      throw error;
    } finally {
      report?.(undefined);
    }
  };
}

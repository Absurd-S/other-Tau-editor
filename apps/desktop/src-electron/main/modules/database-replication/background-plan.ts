import type {
  ReplicaStore,
  ReplicaStoreOptions,
  ReplicaCommitted,
} from "@tau/database-replication/store";
import type { TablePolicy } from "@tau/db-schema/replication";
import Database from "better-sqlite3";
import { rm, stat } from "node:fs/promises";
import { prepareReplicaImage, replicaEventSchema, type VerificationHost } from "./verified-image";
import { ReplicaDriver, appendReplicaEvents } from "./driver";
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

/** 离线或暂停时合并本机唤醒，规划碰撞后即使没有新写入也能重试。 */
export function desktopReconcileScheduler(
  signal: AbortSignal,
  current: () => { store: ReplicaStore; busy: boolean } | undefined
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let queuedAt: number | undefined;
  let collisions = 0;
  const delay = () => 1000 * 2 ** Math.min(collisions, 5);
  const schedule = () => {
    if (signal.aborted) return;
    queuedAt ??= Date.now();
    if (running || timer) return;
    timer = setTimeout(run, delay());
    timer.unref?.();
  };
  async function run() {
    timer = undefined;
    if (signal.aborted) return;
    const session = current();
    if (!session) return;
    if (session.busy) return schedule();
    const first = queuedAt ?? Date.now();
    queuedAt = undefined;
    running = true;
    try {
      await session.store.reconcileRemote({ retryStale: true });
      collisions = 0;
    } catch (error) {
      if (signal.aborted) return;
      const stale = error instanceof Error && error.message.startsWith("REPLICA_PLAN_STALE");
      if (stale) {
        collisions++;
        queuedAt = first;
      } else collisions = 0;
      session.store.diagnostics.changed(
        "plan",
        "stale",
        {
          role: "source",
          queueMs: Math.max(0, Date.now() - first),
          ...(stale ? { retryMs: delay(), count: collisions } : {}),
        },
        error
      );
    } finally {
      running = false;
      if (queuedAt !== undefined) schedule();
    }
  }
  signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
  return schedule;
}

export function desktopBackgroundPlan(
  policies: Readonly<Record<string, TablePolicy>>,
  check: () => void,
  signal: AbortSignal,
  reportVerification?: (
    value: import("@tau/database-replication/progress").ReplicaSyncProgress | undefined
  ) => void
): NonNullable<ReplicaStoreOptions["backgroundPlan"]> {
  return async (source, verified, progress, request) => {
    const started = Date.now();
    const { db } = source.driver;
    const eventSchema =
      request?.beforeInstall && request.workerMirror && !request.maintenance
        ? replicaEventSchema(db)
        : undefined;
    const file = db.name;
    const identity =
      eventSchema !== undefined && file && !db.memory
        ? await stat(file, { bigint: true })
        : undefined;
    const target =
      identity && eventSchema !== undefined
        ? { file, device: identity.dev, inode: identity.ino, eventSchema }
        : undefined;
    let receipt: { installed: ReplicaCommitted; stamp: string; events: number } | undefined;
    const snapshot = await backupDesktopRollup(source, check);
    const mirrorFile = request?.workerMirror ? undefined : snapshot.file + ".facts";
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
          maintenance: request?.maintenance,
          target,
          configuration: source.configuration,
          profileHash: source.profile.hash,
          policies,
          previousProfiles: source.previousProfiles,
        },
        signal,
        progress ?? report,
        source.diagnostics,
        undefined,
        {
          installation(step) {
            if (step.phase === "committed") request?.committed?.(step.notice);
            check();
            if (!target || !request?.beforeInstall || replicaEventSchema(db) !== target.eventSchema)
              throw new Error("REPLICA_PLAN_STALE");
            if (step.phase === "before") request.beforeInstall();
            else if (step.phase === "events") appendReplicaEvents(db, step.rows);
            else
              receipt = {
                installed: step.notice,
                stamp: source.driver.stamp(),
                events: step.events,
              };
          },
        }
      );
      source.diagnostics.emit("plan", "summary", {
        role: "candidate",
        step: "plan-worker",
        durationMs: Date.now() - workerStart,
      });
      check();
      if (receipt) {
        await snapshot.close();
        return receipt;
      }
      if (!result) throw new Error("REPLICA_PLAN_INVALID: 后台规划未返回核验结果");
      if (mirrorFile) await rm(snapshot.file);
      else await snapshot.close();
      check();
      source.diagnostics.emit("plan", "summary", {
        role: "candidate",
        mode: "full",
        count: result.events,
        durationMs: Date.now() - started,
      });
      return {
        result,
        mirror: mirrorFile ? new PlanningMirror(mirrorFile, snapshot.close) : undefined,
      };
    } catch (error) {
      await snapshot.close();
      throw error;
    } finally {
      report?.(undefined);
    }
  };
}

export function desktopBackgroundVerification(
  host: VerificationHost,
  policies: Readonly<Record<string, TablePolicy>>,
  signal: AbortSignal,
  check = () => signal.throwIfAborted()
): NonNullable<ReplicaStoreOptions["backgroundVerification"]> {
  return {
    check,
    async image(source, scope, context, operation, evidence) {
      const db = source.driver.db;
      const plan = prepareReplicaImage(host, db, scope, context, operation, evidence);
      if (!plan) return;
      const { header, pages, pageSize } = plan;
      let result: string | undefined;
      // 关库会先取消规划。签发只在原连接仍有效、原水位未变时进行。
      const active = operation === "read" ? signal : undefined;
      await runActivationWorker(
        {
          kind: "image",
          file: db.name,
          image: { header, pages, pageSize },
          read: operation === "read",
        },
        active,
        undefined,
        source.diagnostics,
        undefined,
        {
          imageDigest(digest, threadId) {
            result = digest;
            source.diagnostics.emit("plan", "prepared", {
              step: "fact-receipt",
              threadId,
              role: "candidate",
              count: pages,
              bytes: pages * pageSize,
            });
          },
        }
      );
      active?.throwIfAborted();
      const digest = result;
      if (!digest) throw new Error("REPLICA_PLAN_INVALID: 缺少映像摘要");
      return () => plan.finish(digest);
    },
    async references(source, targetIndex, beforeInstall) {
      const file = source.driver.db.name;
      const info = await stat(file, { bigint: true });
      await runActivationWorker(
        {
          kind: "references",
          file,
          targetIndex,
          device: info.dev,
          inode: info.ino,
          configuration: source.configuration,
          profileHash: source.profile.hash,
          policies,
          previousProfiles: source.previousProfiles,
        },
        signal,
        undefined,
        source.diagnostics,
        undefined,
        { references: beforeInstall }
      );
      signal.throwIfAborted();
    },
    async admissions(source, owners) {
      const file = source.driver.db.name;
      const info = await stat(file, { bigint: true });
      let result: ReturnType<ReplicaStore["collectAdmissionRanges"]> | undefined;
      await runActivationWorker(
        {
          kind: "admissions",
          owners,
          file,
          device: info.dev,
          inode: info.ino,
          configuration: source.configuration,
          profileHash: source.profile.hash,
          policies,
          previousProfiles: source.previousProfiles,
        },
        signal,
        undefined,
        source.diagnostics,
        undefined,
        {
          admissions(ranges) {
            result = ranges;
          },
        }
      );
      signal.throwIfAborted();
      if (!result) throw new Error("REPLICA_PLAN_INVALID");
      return result;
    },
    async audit(source) {
      await runActivationWorker(
        {
          kind: "audit",
          file: source.driver.db.name,
          configuration: source.configuration,
          profileHash: source.profile.hash,
          policies,
          previousProfiles: source.previousProfiles,
        },
        signal,
        undefined,
        source.diagnostics
      );
      signal.throwIfAborted();
    },
  };
}

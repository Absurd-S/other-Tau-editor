import { useEffect, useSyncExternalStore } from "react";
import { replicaDiagnosticError } from "@tau/database-replication/diagnostics";
import { subscribeContentUpdateAll } from "../features/cards/contentSyncBus";
import { captureContentWriteContext } from "../services/content-write-context";
import { startMobileReplicaBackground } from "../services/replica-background";
import { observePreparationTasks } from "../utils/perf";
import { subscribeReplicaCommits } from "../services/replica-notices";
import { useMobilePlugins } from "./plugins/context";
import {
  databaseReplacementState,
  subscribeDatabaseReplacement,
  replicaIntentVersion,
} from "../services/database-runtime";

export function LocalDatabaseBackground({ database }: { database: string }) {
  const plugins = useMobilePlugins();
  const sync = plugins?.workspaceId === database ? plugins.sync : undefined;
  const intent = useSyncExternalStore(subscribeDatabaseReplacement, () =>
    replicaIntentVersion(database)
  );
  const replacement = useSyncExternalStore(subscribeDatabaseReplacement, () =>
    databaseReplacementState(database)
  );
  useEffect(() => {
    if (!database || replacement.active) return;
    const lease = startMobileReplicaBackground(database, sync);
    return () => {
      void lease.close().catch(error =>
        console.warn("[replica] 同步后台关闭未完成", {
          errorName: error instanceof Error ? error.name : "Error",
        })
      );
    };
  }, [database, sync, replacement.active, replacement.version, intent]);
  useEffect(() => {
    if (!database || replacement.active) return;
    let disposed = false;
    let worker: import("../services/content-preparation").LocalContentPreparation | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const earlyChanges = new Set<number>();
    let stopNotices: (() => void) | undefined;
    let wake = false;
    let failureDelay = 0;
    let task: Promise<void> | undefined;
    const check = () => {
      if (disposed || document.visibilityState === "hidden")
        throw new Error("CONTENT_SESSION_CHANGED: 正文后台准备已暂停");
    };
    const run = () => {
      if (disposed || document.visibilityState === "hidden" || task) return;
      clearTimeout(timer);
      wake = false;
      task = (async () => {
        const context = await captureContentWriteContext(database);
        check();
        const { LocalContentPreparation } = await import("../services/content-preparation");
        check();
        if (!worker) {
          worker = new LocalContentPreparation();
          void subscribeReplicaCommits(context, tables => worker?.historyChanged(tables))
            .then(stop => {
              if (disposed) stop();
              else stopNotices = stop;
            })
            .catch(() => worker?.retryWithoutNotices());
        }
        for (const id of earlyChanges) worker.changed(id);
        earlyChanges.clear();
        const finish = observePreparationTasks();
        const results = await worker.flush(context, check).finally(finish);
        failureDelay = 0;
        const failed = results.filter(result => result.status === "failed");
        if (failed.length)
          console.warn("[local-content] 后台准备保留待处理项", {
            failures: failed.map(result => ({
              contentId: result.contentId,
              ...result.trace,
              ...(result.retryMs === null
                ? { waitingForChange: true }
                : { retryMs: result.retryMs }),
              code: replicaDiagnosticError(new Error(result.error)),
            })),
          });
      })()
        .catch(error => {
          failureDelay = Math.min(60_000, (failureDelay || 1000) * 2);
          if (!disposed && document.visibilityState !== "hidden")
            console.warn("[local-content] 后台准备暂未完成，原输入已保留", {
              step: "scan",
              code: replicaDiagnosticError(
                error instanceof Error ? error : new Error(String(error))
              ),
            });
        })
        .finally(() => {
          task = undefined;
          if (!disposed && document.visibilityState !== "hidden")
            timer = setTimeout(run, wake ? 250 : failureDelay || worker?.nextDelay || 1000);
        });
    };
    const unsubscribe = subscribeContentUpdateAll(({ contentId, sourceId }) => {
      if (sourceId === "local-content-preparation") return;
      if (worker) worker.changed(contentId);
      else earlyChanges.add(contentId);
      if (!wake && !task) {
        clearTimeout(timer);
        timer = setTimeout(run, 250);
      }
      wake = true;
    });
    document.addEventListener("visibilitychange", run);
    run();
    return () => {
      disposed = true;
      unsubscribe();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", run);
      stopNotices?.();
      worker?.stop();
    };
  }, [database, replacement.active, replacement.version]);

  useEffect(() => {
    if (!database || replacement.active) return;
    let disposed = false;
    let lastErrorName: string | undefined;
    let task: Promise<void> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = () => {
      if (disposed || document.visibilityState === "hidden")
        throw new Error("DATABASE_REPLACED: 活动日桶结算已暂停");
    };
    const run = () => {
      if (disposed || task || document.visibilityState === "hidden") return;
      clearTimeout(timer);
      const delay = 1000;
      task = (async () => {
        const context = await captureContentWriteContext(database);
        check();
        const { settleOperationDailyCounts } = await import("../services/tauri");
        check();
        await settleOperationDailyCounts(context);
        check();
        lastErrorName = undefined;
      })()
        .catch(error => {
          const errorName = error instanceof Error ? error.name : "Error";
          if (!disposed && document.visibilityState !== "hidden" && lastErrorName !== errorName) {
            lastErrorName = errorName;
            console.warn("[database] 活动日桶结算失败，明细保留", {
              errorName,
            });
          }
        })
        .finally(() => {
          task = undefined;
          if (!disposed && document.visibilityState !== "hidden") timer = setTimeout(run, delay);
        });
    };
    document.addEventListener("visibilitychange", run);
    run();
    return () => {
      disposed = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", run);
    };
  }, [database, replacement.active, replacement.version]);
  return null;
}

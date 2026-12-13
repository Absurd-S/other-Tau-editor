import { useEffect, useSyncExternalStore } from "react";
import { replicaDiagnosticError } from "@tau/database-replication/diagnostics";
import { subscribeContentUpdateAll } from "../features/cards/contentSyncBus";
import { captureContentWriteContext } from "../services/content-write-context";
import { startMobileReplicaBackground } from "../services/replica-background";
import { useMobilePlugins } from "./plugins/context";
import {
  databaseReplacementState,
  subscribeDatabaseReplacement,
  replicaIntentVersion,
} from "../services/database-runtime";

export function LocalDatabaseBackground({ database }: { database: string }) {
  const plugins = useMobilePlugins();
  const intent = useSyncExternalStore(subscribeDatabaseReplacement, () =>
    replicaIntentVersion(database)
  );
  const replacement = useSyncExternalStore(subscribeDatabaseReplacement, () =>
    databaseReplacementState(database)
  );
  useEffect(() => {
    if (!database || replacement.active) return;
    const lease = startMobileReplicaBackground(
      database,
      plugins?.workspaceId === database ? plugins.sync : undefined
    );
    return () => {
      void lease.close().catch(error =>
        console.warn("[replica] 同步后台关闭未完成", {
          errorName: error instanceof Error ? error.name : "Error",
        })
      );
    };
  }, [database, plugins, replacement.active, replacement.version, intent]);
  useEffect(() => {
    if (!database || replacement.active) return;
    let disposed = false;
    let worker: import("../services/content-preparation").LocalContentPreparation | undefined;
    let task: Promise<void> | undefined;
    const check = () => {
      if (disposed || document.visibilityState === "hidden")
        throw new Error("CONTENT_SESSION_CHANGED: 正文后台准备已暂停");
    };
    const run = () => {
      if (disposed || document.visibilityState === "hidden") return;
      task ??= (async () => {
        const context = await captureContentWriteContext(database);
        check();
        const { LocalContentPreparation } = await import("../services/content-preparation");
        check();
        worker ??= new LocalContentPreparation();
        const results = await worker.flush(context, check);
        const failed = results.filter(result => result.status === "failed");
        if (failed.length)
          console.warn("[local-content] 后台准备保留待处理项", {
            failures: failed.map(result => ({
              contentId: result.contentId,
              step: result.trace.step,
              documentHash: result.trace.documentHash,
              retryMs: result.retryMs,
              code: replicaDiagnosticError(new Error(result.error)),
            })),
          });
      })()
        .catch(error => {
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
        });
    };
    const unsubscribe = subscribeContentUpdateAll(({ contentId, sourceId }) => {
      if (sourceId !== "local-content-preparation") worker?.changed(contentId);
    });
    const timer = setInterval(run, 1000);
    document.addEventListener("visibilitychange", run);
    run();
    return () => {
      disposed = true;
      unsubscribe();
      clearInterval(timer);
      document.removeEventListener("visibilitychange", run);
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

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { replicaDiagnosticError } from "@tau/database-replication/diagnostics";
import {
  subscribeContentPreparation,
  subscribeContentUpdateAll,
} from "../features/cards/contentSyncBus";
import { useKeepScreenAwake } from "../hooks/useKeepScreenAwake";
import { captureContentWriteContext } from "../services/content-write-context";
import {
  canPrepareReplicaChanges,
  startMobileReplicaBackground,
  subscribeMobileReplicaProgress,
} from "../services/replica-background";
import { isMobileForeground, observeMobileLifecycle } from "../services/mobile-lifecycle";
import { observePreparationTasks } from "../utils/perf";
import { subscribeReplicaCommits } from "../services/replica-notices";
import { useMobilePlugins } from "./plugins/context";
import {
  databaseReplacementState,
  subscribeDatabaseReplacement,
  replicaIntentVersion,
} from "../services/database-runtime";

export function LocalDatabaseBackground({ database }: { database: string }) {
  const preparation = useRef<
    import("../services/replica-host").ReplicaContentPreparation | undefined
  >(undefined);
  const plugins = useMobilePlugins();
  const sync = plugins?.workspaceId === database ? plugins.sync : undefined;
  const intent = useSyncExternalStore(subscribeDatabaseReplacement, () =>
    replicaIntentVersion(database)
  );
  const replacement = useSyncExternalStore(subscribeDatabaseReplacement, () =>
    databaseReplacementState(database)
  );
  const [syncing, setSyncing] = useState(false);
  useKeepScreenAwake(syncing && !replacement.active);
  useEffect(() => {
    setSyncing(false);
    if (!database || replacement.active) return;
    const unsubscribe = subscribeMobileReplicaProgress((context, status) => {
      if (context.database === database && context.version === replacement.version)
        setSyncing(status.phase === "syncing" && !status.quietCheck);
    });
    const lease = startMobileReplicaBackground(database, sync, () => preparation.current);
    return () => {
      unsubscribe();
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
    let firstChange: number | undefined;
    let lastChange = 0;
    const changeDelay = () =>
      Math.max(0, Math.min(lastChange + 180, (firstChange ?? lastChange) + 1000) - Date.now());
    let failureDelay = 0;
    let task: Promise<void> | undefined;
    const hidden = () => !isMobileForeground();
    const listeners = new Set<() => void>();
    const changed = () => {
      for (const listener of listeners) listener();
    };
    let preparingChanges = false;
    const canRun = () => !disposed && (!hidden() || canPrepareReplicaChanges(database));
    const run = (checkWork?: () => void) => {
      const check = () => {
        checkWork?.();
        if (!canRun()) throw new Error("CONTENT_SESSION_CHANGED: 正文后台准备已暂停");
      };
      if (!canRun() || task || (hidden() && !earlyChanges.size && !worker?.hasChanges)) return;
      clearTimeout(timer);
      const editing = wake;
      wake = false;
      firstChange = undefined;
      preparingChanges = !!(earlyChanges.size || worker?.hasChanges);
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
        // 保存触发的准备只看已知正文，旧缓存和历史缺口仍由空闲轮次发现。
        const results = await worker
          .flush(context, check, () => editing || hidden())
          .finally(finish);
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
          if (!disposed && isMobileForeground())
            console.warn("[local-content] 后台准备暂未完成，原输入已保留", {
              step: "scan",
              code: replicaDiagnosticError(
                error instanceof Error ? error : new Error(String(error))
              ),
            });
        })
        .finally(() => {
          task = undefined;
          preparingChanges = false;
          if (!disposed) changed();
          if (canRun() && (!hidden() || wake || worker?.hasChanges))
            timer = setTimeout(
              run,
              wake ? changeDelay() : failureDelay || worker?.nextDelay || 1000
            );
        });
    };
    // 系统唤醒不触发 visibilitychange，直接接续当前库已知的正文任务。
    preparation.current = {
      pending: () => !!(earlyChanges.size || worker?.hasChanges || preparingChanges),
      running: () => preparingChanges,
      subscribe(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      async flush(checkWork) {
        await task;
        checkWork();
        if (!earlyChanges.size && !worker?.hasChanges) return;
        run(checkWork);
        await task;
        checkWork();
      },
    };
    const schedule = (contentId: number) => {
      if (worker) worker.changed(contentId);
      else earlyChanges.add(contentId);
      // 连续保存等到短暂停顿再准备同一篇正文，持续输入也要定期归档。
      lastChange = Date.now();
      firstChange ??= lastChange;
      if (!task) {
        clearTimeout(timer);
        timer = setTimeout(run, changeDelay());
      }
      wake = true;
      if (task) preparingChanges = true;
      changed();
    };
    const stopRequests = subscribeContentPreparation(database, schedule);
    const unsubscribe = subscribeContentUpdateAll(({ contentId, sourceId }) => {
      if (sourceId !== "local-content-preparation") schedule(contentId);
    });
    const onVisibility = () => {
      clearTimeout(timer);
      // 同一事件里先让同步宿主确定是否允许收尾，再决定是否处理刚保存的正文。
      if (hidden()) timer = setTimeout(run, 0);
      else run();
    };
    const stopVisibility = observeMobileLifecycle(onVisibility);
    run();
    return () => {
      disposed = true;
      preparation.current = undefined;
      stopRequests();
      unsubscribe();
      clearTimeout(timer);
      stopVisibility();
      listeners.clear();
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
      if (disposed || !isMobileForeground())
        throw new Error("DATABASE_REPLACED: 活动日桶结算已暂停");
    };
    const run = () => {
      if (disposed || task || !isMobileForeground()) return;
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
          if (!disposed && isMobileForeground() && lastErrorName !== errorName) {
            lastErrorName = errorName;
            console.warn("[database] 活动日桶结算失败，明细保留", {
              errorName,
            });
          }
        })
        .finally(() => {
          task = undefined;
          if (!disposed && isMobileForeground()) timer = setTimeout(run, delay);
        });
    };
    const stopVisibility = observeMobileLifecycle(run);
    run();
    return () => {
      disposed = true;
      clearTimeout(timer);
      stopVisibility();
    };
  }, [database, replacement.active, replacement.version]);
  return null;
}

import type { ReplicaSyncProgress } from "@tau/database-replication/progress";
import { on } from "@/electron";
import { connectDatabaseByName } from "@/commands/database";
import useSettingStore from "@/stores/useSettingStore";
import { suspendWindowReads } from "@/services/command-context";
import { queryClient } from "@/queryClient";

const CONNECT_IDLE_TIMEOUT_MS = 120_000;

async function connectWithProgressTimeout(databaseName: string) {
  const timeout = Promise.withResolvers<never>();
  let lastProgress = performance.now();
  const checkIdle = () => {
    const remaining = CONNECT_IDLE_TIMEOUT_MS - (performance.now() - lastProgress);
    if (remaining > 0) timer = setTimeout(checkIdle, Math.ceil(remaining));
    else
      timeout.reject(
        new Error(`数据库连接超时（连续 ${CONNECT_IDLE_TIMEOUT_MS / 1000} 秒无新进度）`)
      );
  };
  let timer = setTimeout(checkIdle, CONNECT_IDLE_TIMEOUT_MS);
  const completedByStage = new Map<string, number>();
  const stop = on(
    "database:replica-progress",
    (_event, payload: { databaseName: string; progress?: ReplicaSyncProgress }) => {
      if (payload.databaseName !== databaseName || !payload.progress) return;
      const { stage, upgrade, completed = 0 } = payload.progress;
      if (!upgrade && stage !== "scanning" && stage !== "verifying-facts" && stage !== "applying")
        return;
      const key = `${upgrade ?? "opening"}:${stage}:${payload.progress.table ?? ""}`;
      if (!Number.isSafeInteger(completed) || completed <= (completedByStage.get(key) ?? -1))
        return;
      completedByStage.set(key, completed);
      lastProgress = performance.now();
    }
  );
  try {
    await Promise.race([connectDatabaseByName(databaseName), timeout.promise]);
  } finally {
    clearTimeout(timer);
    stop?.();
  }
}

export async function ensureDatabaseReady(onError?: (message: string) => void): Promise<boolean> {
  const { inited } = useSettingStore.getState();
  const active = useSettingStore.getState().setting.database.active;
  if (!inited || !active) {
    console.warn("[shell] 未找到已初始化的数据库配置，数据命令将不可用");
    return false;
  }
  const opening = suspendWindowReads();
  const current = () =>
    opening.current() && useSettingStore.getState().setting.database.active === active;
  try {
    await connectWithProgressTimeout(active);
    if (!current()) return false;
    // 页面栈重建不会清除全局查询；开放新库页面前移除旧缓存并取消其在途查询。
    queryClient.getQueryCache().clear();
    if (!opening.resume(active)) throw new Error("资料库连接尚未就绪");
    return true;
  } catch (e) {
    if (!current()) return false;
    onError?.(e instanceof Error ? e.message : String(e));
    console.warn("[shell] 数据库连接失败：", e);
    return false;
  }
}

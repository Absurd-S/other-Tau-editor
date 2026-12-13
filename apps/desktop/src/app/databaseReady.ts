import { connectDatabaseByName } from "@/commands/database";
import useSettingStore from "@/stores/useSettingStore";
import { suspendWindowReads } from "@/services/command-context";
import { queryClient } from "@/queryClient";

const CONNECT_TIMEOUT_MS = 120_000;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`数据库连接超时（${ms}ms）`)), ms);
    promise.then(
      value => {
        clearTimeout(timer);
        resolve(value);
      },
      reason => {
        clearTimeout(timer);
        reject(reason);
      }
    );
  });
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
    await withTimeout(connectDatabaseByName(active), CONNECT_TIMEOUT_MS);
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

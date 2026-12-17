import { useEffect } from "react";
import { useDatabaseChangeEffect } from "./useDatabaseChangeEffect";
import { on } from "@/electron";
import useChatSessionStore, {
  MAIN_CHAT_BUCKET,
  type ChatBucketRef,
} from "@/stores/useChatSessionStore";
import useSettingStore from "@/stores/useSettingStore";
import { getChatDatabase, setChatDatabase } from "@/services/chatDatabase";
import { getWindowReadConnection } from "@/services/command-context";
import type { DatabaseReplicaNotice } from "../../shared/database-reads";

export function subscribeChatCatalog(bucket: ChatBucketRef) {
  return on("database:replica-committed", (_event, notice: DatabaseReplicaNotice) => {
    if (
      notice.origin === "local" ||
      notice.databaseName.replace(/\.db$/, "") !== getChatDatabase() ||
      getWindowReadConnection(notice.databaseName)?.connectionId !== notice.connectionId
    )
      return;

    // 同步只重读目录，切库用的 reloadAll 会释放当前会话和草稿。
    const store = useChatSessionStore.getState();
    if (notice.tables.includes("chat_session")) void store.loadBucket(bucket);
    if (bucket.scope === "main-chat" && notice.tables.includes("chat_group"))
      void store.loadGroups();
  });
}

/**
 * 全局初始化聊天数据的 Hook
 *
 * 在数据库连接或切换时加载主聊天的会话目录与对话分组（只有元数据，消息打开时才读 JSONL）。
 * 其它场景（PDF / 视频笔记 / 学习项目）的列表由各自面板按所属对象加载。
 * 应该在应用顶层（如 App.tsx）调用一次。
 */
export const useInitChatData = () => {
  useDatabaseChangeEffect(() => {
    setChatDatabase(useSettingStore.getState().setting.database.active);
    const store = useChatSessionStore.getState();
    // 切库：旧库已打开的对话作废、已加载的列表按新库重读
    void store.reloadAll().then(() => store.loadBucket(MAIN_CHAT_BUCKET));
    void store.loadGroups();
  });
  useEffect(() => subscribeChatCatalog(MAIN_CHAT_BUCKET), []);
};

import { listen } from "@tauri-apps/api/event";
import type { QueryClient } from "@tanstack/react-query";
import { getQueryClient } from "../router/query/PageQueryProvider";
import { publishReminderChange } from "../features/reminders/changes";
import { assertContentWriteContext, type ContentWriteContext } from "./content-write-context";
import { MOBILE_AI_ENABLED } from "../config/aiFeature";

export async function subscribeReplicaCommits(
  context: ContentWriteContext,
  changed: (tables: readonly string[]) => void
): Promise<() => void> {
  let closed = false;
  const stop = await listen<unknown>("database:replica-committed", ({ payload }) => {
    if (closed || !payload || typeof payload !== "object") return;
    const tables = Reflect.get(payload, "tables");
    if (
      Reflect.get(payload, "database") !== context.database ||
      Reflect.get(payload, "generation") !== context.generation ||
      !Array.isArray(tables) ||
      !tables.length ||
      tables.length > 256 ||
      tables.some(table => typeof table !== "string")
    )
      return;
    try {
      assertContentWriteContext(context);
    } catch {
      return;
    }
    changed(tables as string[]);
  });
  return () => {
    closed = true;
    stop();
  };
}

/** 提交通知只在当前资料库后台刷新，进行中的查询完成后再补追一次较新的提交。 */
export async function subscribeReplicaNotices(
  context: ContentWriteContext,
  client: QueryClient = getQueryClient()
): Promise<() => void> {
  let closed = false,
    dirty = false,
    chatsDirty = true;
  let task: Promise<void> | undefined;
  let chatsTask: Promise<void> | undefined;
  const active = () => {
    if (closed) return false;
    try {
      assertContentWriteContext(context);
      return true;
    } catch {
      return false;
    }
  };
  const refreshChats = () => {
    if (chatsTask || !chatsDirty || !MOBILE_AI_ENABLED || !active()) return;
    chatsDirty = false;
    chatsTask = import("./aiChat/chatController")
      .then(async ({ refreshChatLibrary }) => {
        if (active())
          await refreshChatLibrary(context.database, () => {
            if (!active()) throw new Error("DATABASE_REPLACED: 对话接收作用域已失效");
          });
      })
      .catch(error => {
        if (active()) console.warn("[replica] 增量已提交，对话刷新暂未完成", error);
      })
      .finally(() => {
        chatsTask = undefined;
        refreshChats();
      });
  };
  const refresh = () => {
    if (!active()) return;
    dirty = true;
    task ??= Promise.resolve()
      .then(async () => {
        while (dirty && active()) {
          dirty = false;
          await client.invalidateQueries({ refetchType: "active" }, { cancelRefetch: false });
          refreshChats();
          if (active()) publishReminderChange();
        }
      })
      .catch(error => {
        if (active()) console.warn("[replica] 增量已提交，查询刷新暂未完成", error);
      })
      .finally(() => {
        task = undefined;
        if (dirty && active()) refresh();
      });
  };
  const stop = await subscribeReplicaCommits(context, tables => {
    if (tables.some(table => table === "chat_session" || table === "chat_session_records"))
      chatsDirty = true;
    refresh();
  });
  refresh();
  return () => {
    closed = true;
    dirty = false;
    chatsDirty = false;
    stop();
  };
}

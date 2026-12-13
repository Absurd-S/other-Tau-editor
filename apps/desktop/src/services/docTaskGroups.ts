/**
 * 编辑器文档待办扩展的项目能力（IDocTaskGroups）：读写主库待办项目。
 * 扩展装饰每次渲染都要同步拿项目列表，这里维护一份本地缓存，项目变化（任意窗口 / AI）后刷新。
 */

import { createTodoGroup, listTodoGroups } from "@/commands/todo";
import type { DocTaskGroupsService } from "@/editor-extensions/doc-tasks/service";
import { emitTodoMutation, TODO_MUTATION_ACTIONS } from "@/mcp/todo/mutation";
import { subscribeTodoMutationEvent } from "@/mcp/todo/events";
import { TONE_OPTIONS, groupDotClass } from "@/utils/groupTone";
import type { TodoGroup } from "@/types";
import { getDocTaskGroups } from "@/commands/doc-tasks";
import type { DocTaskGroup } from "@/entity/doc-tasks";
import { logThrottled } from "@/utils/throttled-log";
import { on } from "@/electron";
import type { DatabaseReplicaNotice } from "../../shared/database-reads";
import {
  bindDatabaseCommands,
  getWindowReadConnection,
  subscribeWindowReads,
} from "./command-context";

const EMPTY_GROUPS: Array<TodoGroup & DocTaskGroup> = [];
interface GroupCache {
  groups: Array<TodoGroup & DocTaskGroup>;
  loaded: boolean;
  revision: number;
  loading: Promise<void> | null;
}
const listeners = new Set<() => void>();
const cache: GroupCache = { groups: EMPTY_GROUPS, loaded: false, revision: 0, loading: null };
const notify = () => listeners.forEach(listener => listener());

function refresh() {
  const connection = getWindowReadConnection();
  if (!connection) return;
  const database = connection.databaseName;
  const revision = ++cache.revision;
  const commands = bindDatabaseCommands({ listTodoGroups }, connection);
  cache.loading = Promise.all([commands.listTodoGroups(), getDocTaskGroups(database)])
    .then(([next, metadata]) => {
      if (cache.revision !== revision) return;
      const aliases = new Map(metadata.map(group => [group.id, group]));
      cache.groups = next
        .filter(g => !g.isSystem && !g.isArchived)
        .map(group => ({
          ...group,
          aliases: aliases.get(group.id)?.aliases,
          reference: aliases.get(group.id)?.reference,
          createdAt: group.createTime,
        }));
      cache.loaded = true;
      notify();
    })
    .catch(error => {
      if (cache.revision !== revision) return;
      // 失败时缓存不会标记 loaded，list() 每次渲染都会重试；不留痕时只看到项目列表是空的。
      // 按库节流，省略的条数随汇总写出
      logThrottled(
        `doc-tasks:${database}`,
        "warn",
        "[doc-tasks] 待办项目加载失败",
        { database },
        error
      );
    })
    .finally(() => {
      if (cache.revision === revision) cache.loading = null;
    });
  return cache.loading;
}

let subscribed = false;
function ensureSubscribed() {
  if (subscribed) return;
  subscribed = true;
  on("database:replica-committed", (_event, notice: DatabaseReplicaNotice) => {
    if (
      getWindowReadConnection(notice.databaseName)?.connectionId === notice.connectionId &&
      notice.tables.some(table =>
        ["todo_group", "doc_task_group_names", "entity_identities"].includes(table)
      )
    )
      void refresh();
  });
  subscribeTodoMutationEvent(event => {
    if (event.entityType === "group") void refresh();
  });
  subscribeWindowReads(() => {
    cache.revision++;
    cache.groups = EMPTY_GROUPS;
    cache.loaded = false;
    cache.loading = null;
    void refresh();
    notify();
  });
}

export const desktopDocTaskGroups: DocTaskGroupsService = {
  list() {
    ensureSubscribed();
    if (!cache.loaded && !cache.loading) void refresh();
    return cache.groups;
  },
  subscribe(listener) {
    ensureSubscribed();
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  async create(title) {
    ensureSubscribed();
    const connection = getWindowReadConnection();
    if (!connection) throw new Error("资料库尚未就绪");
    const revision = cache.revision;
    const commands = bindDatabaseCommands({ createTodoGroup }, connection);
    const group = await commands.createTodoGroup({ title, color: TONE_OPTIONS[4].color });
    if (cache.revision !== revision) throw new Error("项目数据已变化，请重新补全");
    const metadata = (await getDocTaskGroups(connection.databaseName)).find(
      item => item.id === group.id
    );
    if (cache.revision !== revision) throw new Error("项目数据已变化，请重新补全");
    const prepared = { ...group, createdAt: group.createTime, reference: metadata?.reference };
    emitTodoMutation({
      source: "doc-tasks",
      entityType: "group",
      action: TODO_MUTATION_ACTIONS.CREATE_GROUP,
      groupId: group.id,
    });
    cache.groups = [...cache.groups.filter(candidate => candidate.id !== group.id), prepared];
    notify();
    return {
      id: group.id,
      title: group.title,
      createdAt: group.createTime,
      reference: metadata?.reference,
    };
  },
  dotClass(groupId) {
    const group = cache.groups.find(g => g.id === groupId);
    return group ? groupDotClass(group.color) : "";
  },
};

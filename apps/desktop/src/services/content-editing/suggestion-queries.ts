import { useQuery } from "@tanstack/react-query";
import { listAgentPermissions, listContentSuggestions } from "@/commands/content";
import { bindDatabaseCommands, getDatabaseConnection } from "@/services/command-context";
import { isElectron, on } from "@/electron";
import { queryClient } from "@/queryClient";
import useSettingStore from "@/stores/useSettingStore";
import {
  CONTENT_AGENT_PERMISSIONS_CHANGED,
  CONTENT_SUGGESTIONS_CHANGED,
  SUGGESTION_BATCH_SIZE,
  type ContentSuggestion,
  type AgentPermissionLevel,
  type ContentAgentPermissionsChange,
  type ContentSuggestionsChange,
} from "@/types/content-suggestion";

const databaseId = (database: string) => database.replace(/\.db$/, "");

export const suggestionKeys = {
  root: (database: string) => ["content-suggestions", databaseId(database)] as const,
  content: (database: string, contentId: number) =>
    [...suggestionKeys.root(database), "content", contentId] as const,
  proposal: (database: string, proposalId: string) =>
    [...suggestionKeys.root(database), "proposal", proposalId] as const,
  item: (database: string, contentId: number, suggestionId: string) =>
    [...suggestionKeys.root(database), "item", contentId, suggestionId] as const,
};

// 显式绑定全局 queryClient：对话工具卡与正文编辑器可能挂在独立渲染根里，不保证在 Provider 下
// 正文列表与定位记录按正文刷新，卡片只重读本次变动的提案。
on(CONTENT_SUGGESTIONS_CHANGED, (_event, change: ContentSuggestionsChange) => {
  const affected = new Set(change.proposalIds);
  void queryClient.invalidateQueries({
    queryKey: suggestionKeys.root(change.databaseName),
    predicate: ({ queryKey }) =>
      change.pruned ||
      (queryKey[2] === "proposal"
        ? typeof queryKey[3] === "string" && affected.has(queryKey[3])
        : queryKey[3] === change.contentId),
  });
});

const permissionKey = (database: string, contentId: number) =>
  ["content-agent-permissions", databaseId(database), contentId] as const;

on(CONTENT_AGENT_PERMISSIONS_CHANGED, (_event, change: ContentAgentPermissionsChange) => {
  void queryClient.invalidateQueries({
    queryKey: permissionKey(change.databaseName, change.contentId),
  });
});

/** 这篇正文上各 Agent 的权限（没有记录的 Agent 即「建议」） */
export function useAgentPermissions(contentId: number | undefined, databaseName?: string) {
  const active = useSettingStore(state => state.setting.database.active);
  const database = databaseName ?? active;
  return useQuery(
    {
      queryKey: permissionKey(database, contentId ?? 0),
      queryFn: () =>
        bindDatabaseCommands(
          { listAgentPermissions },
          { databaseName: database }
        ).listAgentPermissions(contentId ?? 0),
      enabled: isElectron && Boolean(contentId) && Boolean(database),
      staleTime: 5 * 60_000,
    },
    queryClient
  );
}

export const permissionOf = (
  permissions: { agent: string; level: AgentPermissionLevel }[] | undefined,
  agent: string
): AgentPermissionLevel => permissions?.find(item => item.agent === agent)?.level ?? "suggest";

/** 正文视图用：该正文待处理与刚接受的建议，打开正文时即取，不依赖发起端窗口。 */
export function useContentSuggestions(contentId: number | undefined, databaseName?: string) {
  const active = useSettingStore(state => state.setting.database.active);
  const database = databaseName ?? active;
  return useQuery(
    {
      queryKey: suggestionKeys.content(database, contentId ?? 0),
      queryFn: () =>
        bindDatabaseCommands(
          { listContentSuggestions },
          { databaseName: database }
        ).listContentSuggestions({ contentId }),
      enabled: isElectron && contentId !== undefined && Boolean(database),
      staleTime: 30_000,
      refetchOnWindowFocus: true,
    },
    queryClient
  );
}

/** 正文定位按条读取历史记录，不受正文近期列表的时限或条数限制。 */
export function useFocusedContentSuggestion(
  contentId: number | undefined,
  suggestionId: string | undefined
) {
  const database = useSettingStore(state => state.setting.database.active);
  return useQuery(
    {
      queryKey: suggestionKeys.item(database, contentId ?? 0, suggestionId ?? ""),
      queryFn: async () => {
        const [suggestion] = await bindDatabaseCommands(
          { listContentSuggestions },
          { databaseName: database }
        ).listContentSuggestions({ contentId, suggestionId });
        return suggestion ?? null;
      },
      enabled: isElectron && contentId !== undefined && Boolean(suggestionId) && Boolean(database),
      staleTime: 30_000,
    },
    queryClient
  );
}

interface ProposalBatch {
  ids: Set<string>;
  result: Promise<Map<string, ContentSuggestion[]>>;
}

const batches = new Map<string, ProposalBatch>();

// 同一轮挂载共享一次读取；每张卡仍独立缓存，空结果也归还给对应的提案。
async function readProposal(database: string, proposalId: string) {
  const connectionId = getDatabaseConnection(database)?.connectionId;
  const key = JSON.stringify([databaseId(database), connectionId]);
  let batch = batches.get(key);
  if (!batch || batch.ids.size >= SUGGESTION_BATCH_SIZE) {
    const ids = new Set<string>();
    const commands = bindDatabaseCommands(
      { listContentSuggestions },
      { databaseName: database, connectionId }
    );
    const result = Promise.resolve().then(async () => {
      if (batches.get(key)?.ids === ids) batches.delete(key);
      const items = await commands.listContentSuggestions({ proposalIds: [...ids] });
      const groups = new Map<string, ContentSuggestion[]>();
      for (const item of items) {
        const group = groups.get(item.proposalId);
        if (group) group.push(item);
        else groups.set(item.proposalId, [item]);
      }
      return groups;
    });
    batch = { ids, result };
    batches.set(key, batch);
  }
  batch.ids.add(proposalId);
  return (await batch.result).get(proposalId) ?? [];
}

/** 对话卡片用：一次提案的全部条目及其状态。 */
export function useProposalSuggestions(proposalId: string | undefined, databaseName?: string) {
  const active = useSettingStore(state => state.setting.database.active);
  const database = databaseName ?? active;
  return useQuery(
    {
      queryKey: suggestionKeys.proposal(database, proposalId ?? ""),
      queryFn: () => (proposalId ? readProposal(database, proposalId) : []),
      enabled: isElectron && Boolean(proposalId) && Boolean(database),
      staleTime: 30_000,
      gcTime: 5 * 60_000,
    },
    queryClient
  );
}

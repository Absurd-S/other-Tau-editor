import { usePluginI18n } from "./i18n";
import {
  useInfiniteQuery,
  useMutation,
  useMutationState,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  fetchPluginCatalog,
  fetchPluginRelease,
  fetchPluginVersions,
  stagePluginRelease,
  fetchPluginCommunity,
  setPluginLiked,
  addPluginComment,
  deletePluginComment,
} from "@/commands/plugin-local";
import type { DesktopPluginRuntime } from "@/app/plugins/runtime";
import {
  installedPlugins,
  installState,
  pendingCount,
  type InstalledPlugin,
  type InstallState,
  type InstallTarget,
} from "./model";
import type { PluginCatalogEntry, PluginCatalogSort } from "@/types/plugin-center";

export function usePluginCommunity(pluginId: string) {
  const client = useQueryClient();
  const queryKey = ["plugins", "community", pluginId];
  const query = useInfiniteQuery({
    queryKey,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => fetchPluginCommunity(pluginId, pageParam),
    getNextPageParam: page => page.nextCursor ?? undefined,
    refetchOnWindowFocus: true,
    retry: false,
  });
  const refresh = () => client.invalidateQueries({ queryKey });
  const like = useMutation({
    mutationFn: (liked: boolean) => setPluginLiked(pluginId, liked),
    onSuccess: refresh,
  });
  const comment = useMutation({
    mutationFn: (input: { message: string; requestId: string }) =>
      addPluginComment(pluginId, input.message, input.requestId),
    onSuccess: refresh,
  });
  const remove = useMutation({
    mutationFn: (commentId: string) => deletePluginComment(pluginId, commentId),
    onSuccess: refresh,
  });
  return { query, like, comment, remove };
}

/** 目录随客户端版本由主进程补全；离线时保留上次结果并显示错误。 */
export function usePluginCatalog(query = "", sort: PluginCatalogSort = "downloads7d") {
  const { t } = usePluginI18n();
  const result = useQuery({
    queryKey: ["plugins", "catalog", query.trim(), sort],
    queryFn: () => fetchPluginCatalog(query, sort),
    staleTime: 60_000,
    refetchOnWindowFocus: true,
    retry: false,
  });
  return {
    data: result.data ?? null,
    loading: result.isPending,
    error:
      result.error instanceof Error
        ? result.error.message
        : result.error
          ? t("common.readFailed")
          : "",
    refresh: () => void result.refetch(),
  };
}

/** 发布记录不可变；详情页展示与安装前的后台判定共用同一缓存。 */
export const pluginReleaseQuery = (releaseId: string | undefined) => ({
  queryKey: ["plugins", "release", releaseId],
  queryFn: () => fetchPluginRelease(releaseId ?? ""),
  staleTime: Infinity,
  retry: false,
});

export function usePluginRelease(releaseId: string | undefined) {
  return useQuery({ ...pluginReleaseQuery(releaseId), enabled: Boolean(releaseId) });
}

/** 中心已发布版本；随详情页打开读取，不随窗口聚焦刷新。 */
export function usePluginVersions(pluginId: string, enabled: boolean) {
  return useQuery({
    queryKey: ["plugins", "versions", pluginId],
    queryFn: () => fetchPluginVersions(pluginId),
    enabled,
    staleTime: 5 * 60_000,
    retry: false,
  });
}

export const retainedPluginDataKey = (workspaceId: string | undefined) =>
  ["plugins", "retained-data", workspaceId ?? ""] as const;

/** 当前资料库及本机安全存储中留有数据的插件摘要；按工作区隔离缓存。 */
export function useRetainedPluginData(runtime: DesktopPluginRuntime | null) {
  const { t } = usePluginI18n();
  const result = useQuery({
    queryKey: retainedPluginDataKey(runtime?.workspaceId),
    queryFn: () => (runtime ? runtime.listRetainedData() : Promise.resolve([])),
    enabled: Boolean(runtime?.canManageRetainedData),
    refetchOnWindowFocus: true,
    retry: false,
  });
  return {
    data: result.data ?? [],
    loading: result.isPending && Boolean(runtime?.canManageRetainedData),
    error:
      result.error instanceof Error
        ? result.error.message
        : result.error
          ? t("retained.loadFailed")
          : "",
    refresh: () => void result.refetch(),
  };
}

export function usePurgeRetainedPluginData(runtime: DesktopPluginRuntime | null) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (pluginId: string) => {
      if (!runtime) throw new Error("插件管理未就绪");
      await runtime.purgeRetainedData(pluginId);
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ["plugins", "retained-data"] }),
  });
}

const INSTALL_RELEASE_KEY = ["plugins", "install-release"] as const;

interface ReleaseInstall {
  target: InstallTarget;
  previous?: InstalledPlugin;
  index: number;
  instanceId: string;
}

export function useInstallRelease(runtime: DesktopPluginRuntime | null) {
  const client = useQueryClient();
  const { mutate, isPending, variables } = useMutation({
    mutationKey: INSTALL_RELEASE_KEY,
    mutationFn: async ({ target, instanceId }: ReleaseInstall) => {
      await stagePluginRelease(target.releaseId, instanceId);
      await runtime?.local?.refresh();
    },
    onSettled: () => {
      void client.invalidateQueries({ queryKey: ["plugins", "catalog"] });
      void client.invalidateQueries({ queryKey: ["plugins", "retained-data"] });
    },
  });
  const install = ({ kind, pluginId, releaseId, version }: InstallTarget) => {
    if (
      !runtime?.local ||
      client.isMutating({
        mutationKey: INSTALL_RELEASE_KEY,
        predicate: mutation =>
          (mutation.state.variables as ReleaseInstall).target.pluginId === pluginId,
      })
    )
      return;
    const installed = installedPlugins(runtime);
    const index = installed.findIndex(item => item.info.id === pluginId);
    mutate({
      target: { kind, pluginId, releaseId, version },
      previous: installed[index],
      index,
      instanceId: runtime.local.instanceId,
    });
  };
  return { install, pendingId: isPending ? variables.target.pluginId : undefined };
}

/** 暂存、注销和重新登记都会触发通知。安装结束前仅保留该插件操作前的展示状态。 */
export function usePluginInventory(runtime: DesktopPluginRuntime | null) {
  const operations = useMutationState({
    filters: { mutationKey: INSTALL_RELEASE_KEY },
    select: ({ state }) => ({
      install: state.variables as ReleaseInstall | undefined,
      status: state.status,
      error: state.error,
    }),
  });
  const latest = new Map<string, (typeof operations)[number]>();
  for (const operation of operations) {
    const { install } = operation;
    if (install && install.instanceId === runtime?.local?.instanceId)
      latest.set(install.target.pluginId, operation);
  }
  const installing = new Set<string>();
  const snapshots: ReleaseInstall[] = [];
  for (const [id, operation] of latest) {
    if (operation.status !== "pending" || !operation.install) continue;
    installing.add(id);
    snapshots.push(operation.install);
  }
  const installed = runtime
    ? installedPlugins(runtime).filter(item => !installing.has(item.info.id))
    : [];
  for (const { previous, index } of snapshots.sort((a, b) => a.index - b.index)) {
    if (previous) installed.splice(index, 0, { ...previous, updating: true });
  }
  const stateFor = (entry: PluginCatalogEntry): InstallState => {
    const id = entry.pluginId;
    const operation = latest.get(id);
    if (operation?.status === "pending" && operation.install)
      return { ...operation.install.target, pending: true };
    const plugin = installed.find(item => item.info.id === id);
    const state = installState(
      entry,
      plugin,
      plugin?.update ?? runtime?.local?.updates.find(item => item.id === id)
    );
    if (
      operation?.error &&
      "releaseId" in state &&
      operation.install?.target.releaseId === state.releaseId
    )
      return { ...state, error: operation.error };
    return state;
  };
  return { installed, stateFor, restartCount: pendingCount(runtime, installing) };
}

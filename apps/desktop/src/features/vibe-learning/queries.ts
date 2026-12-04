import { getVLNotesByProjectId, getVLResourcesByProjectId } from "@/commands/vibe-learning";
import { useDatabaseCommands } from "@/hooks/useDatabaseCommands";
import { useActiveDatabaseQuery } from "@/hooks/useDatabaseQuery";
/**
 * Notebook 模块数据源。形态与 features/projects/queries.ts 同构：
 * 列表全量轻表，变更后整域 ["vibe-learning"] 失效重拉。
 */

import { useEffect } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { off, on } from "@/electron";
import useSettingStore from "@/stores/useSettingStore";
import { listNotebookPluginOutputs } from "@/commands/plugin-entities";
import type { DomainEventMessage } from "@/types/domain-events";
import type { PluginEntityRecord } from "@/types/plugin-entities";
import {
  listVibeLearningProjects,
  getVibeLearningProject,
  createVibeLearningProject,
  updateVibeLearningProject,
  deleteVibeLearningProject,
  recordVibeLearningProjectOpen,
} from "@/commands/vibe-learning-project";
import type {
  VibeLearningOpenedItem,
  VibeLearningProject,
  VibeLearningProjectSummary,
} from "@/types";
import type { CockpitMutations } from "@/features/shared/cockpit/types";

const notebookCommands = {
  getVibeLearningProject,
  createVibeLearningProject,
  updateVibeLearningProject,
  deleteVibeLearningProject,
  recordVibeLearningProjectOpen,
};
const databaseReads = { listVibeLearningProjects, getVibeLearningProject };

/* 空值兜底用模块级常量：?? [] 每次渲染新建引用会击穿下游 useMemo deps 链 */
const EMPTY_ITEMS: VibeLearningProjectSummary[] = [];

export function useNotebookUpdates(projectId?: number, refreshResources?: () => void) {
  const databaseName = useSettingStore(state => state.setting.database.active);
  const queryClient = useQueryClient();
  useEffect(() => {
    const changed = (_event: unknown, update: { databaseName: string; projectId: number }) => {
      if (update.databaseName.replace(/\.db$/, "") !== databaseName.replace(/\.db$/, "")) return;
      void queryClient.invalidateQueries({ queryKey: ["vibe-learning"] });
      if (update.projectId === projectId) refreshResources?.();
    };
    on("vibe-learning:updated", changed);
    return () => off("vibe-learning:updated", changed);
  }, [databaseName, projectId, queryClient, refreshResources]);
}

export function useVibeLearningSnapshot(): {
  items: VibeLearningProjectSummary[];
  loading: boolean;
} {
  useNotebookUpdates();
  const query = useActiveDatabaseQuery(databaseReads, {
    queryKey: ["vibe-learning", "list"],
    queryFn: commands => commands.listVibeLearningProjects(),
    staleTime: 60_000,
    refetchOnWindowFocus: true,
  });
  return { items: query.data ?? EMPTY_ITEMS, loading: query.isPending };
}

/** 记录打开：进入 Notebook 或切换资料 / 笔记各记一次；item 缺省时保留上次打开的条目 */
export function useRecordVibeLearningOpen(
  id: number,
  item: VibeLearningOpenedItem | undefined,
  ready: boolean
) {
  const database = useSettingStore(state => state.setting.database.active);
  const { commands } = useDatabaseCommands(notebookCommands, database);
  const queryClient = useQueryClient();
  const kind = item?.kind;
  const itemId = item?.id;
  useEffect(() => {
    if (!ready) return;
    commands
      .recordVibeLearningProjectOpen(
        id,
        kind && itemId !== undefined ? { kind, id: itemId } : undefined
      )
      .then(() => queryClient.invalidateQueries({ queryKey: ["vibe-learning", "list"] }))
      .catch(error => console.error("[vibe-learning] 记录打开失败", error));
  }, [id, kind, itemId, ready, queryClient, commands]);
}

export function useVibeLearningDetail(id: number): {
  project: VibeLearningProject | null;
  loading: boolean;
} {
  const query = useActiveDatabaseQuery(databaseReads, {
    queryKey: ["vibe-learning", "detail", id],
    queryFn: commands => commands.getVibeLearningProject(id),
    enabled: Number.isFinite(id),
    staleTime: 60_000,
  });
  return { project: query.data ?? null, loading: query.isPending };
}

const materialReads = { getVibeLearningProject, getVLNotesByProjectId, getVLResourcesByProjectId };
const emptyResources: import("@/types/vibe-learning").VLResource[] = [];
const emptyNotes: import("@/types/vibe-learning").VLNote[] = [];
export function useNotebookMaterials(projectId: number) {
  const query = useActiveDatabaseQuery(materialReads, {
    queryKey: ["vibe-learning", "materials", projectId],
    queryFn: async commands => {
      const [project, resources, notes] = await Promise.all([
        commands.getVibeLearningProject(projectId),
        commands.getVLResourcesByProjectId(projectId),
        commands.getVLNotesByProjectId(projectId),
      ]);
      return { project, resources, notes };
    },
    enabled: Number.isSafeInteger(projectId) && projectId > 0,
  });
  return {
    ...query,
    project: query.data?.project ?? null,
    resources: query.data?.resources ?? emptyResources,
    notes: query.data?.notes ?? emptyNotes,
    loading: query.isPending,
  };
}

export function useVibeLearningMutations(): CockpitMutations {
  const database = useSettingStore(state => state.setting.database.active);
  const { commands } = useDatabaseCommands(notebookCommands, database);
  const queryClient = useQueryClient();
  const invalidate = () => void queryClient.invalidateQueries({ queryKey: ["vibe-learning"] });

  const patch = async (id: number, changes: Partial<VibeLearningProject>) => {
    const project = await commands.getVibeLearningProject(id);
    if (!project) return;
    await commands.updateVibeLearningProject({ ...project, ...changes });
    invalidate();
  };

  return {
    async create({ title, desc }) {
      const created = await commands.createVibeLearningProject({ title, desc });
      invalidate();
      return created;
    },
    async updateInfo(id, title, desc) {
      await patch(id, { title, desc });
    },
    async togglePin(id, pinned) {
      await patch(id, { pinned });
    },
    async setArchived(id, archived) {
      // 归档即退出活跃空间，同时清置顶（置顶段不再捞起）
      await patch(id, archived ? { archived, pinned: false } : { archived });
    },
    async remove(id) {
      /* 先释放学习对话的宿主会话与运行态（与删 PDF 同理）：主进程删项目时连对话文件一起删，
         宿主还开着的话会往已删的文件里继续写 */
      const { default: useChatSessionStore } = await import("@/stores/useChatSessionStore");
      await useChatSessionStore
        .getState()
        .releaseBucket({ scope: "vibe-learning-chat", domainRef: String(id) });
      await commands.deleteVibeLearningProject(id);
      invalidate();
    },
  };
}

const EMPTY_OUTPUTS: PluginEntityRecord[] = [];

/**
 * Notebook 的插件产物（经 output 关联指向它的插件实体）。插件实体增删改、同步下载替换库时刷新；
 * 插件自己改名、删除也会经业务事件反映到列表。
 */
export function useNotebookPluginOutputs(
  databaseName: string,
  notebookId: number,
  version: number
) {
  const queryClient = useQueryClient();
  const queryKey = ["vibe-learning", "plugin-outputs", databaseName, notebookId] as const;
  useEffect(() => {
    const handle = (_event: unknown, message: DomainEventMessage) => {
      if (message.databaseName.replace(/\.db$/, "") !== databaseName.replace(/\.db$/, "")) return;
      if (message.events.some(e => e.type.startsWith("entity.") || e.type === "workspace.reset"))
        void queryClient.invalidateQueries({ queryKey });
    };
    on("domain-events", handle);
    return () => off("domain-events", handle);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [databaseName, notebookId, queryClient]);
  const query = useQuery({
    queryKey: [...queryKey, version],
    queryFn: () => listNotebookPluginOutputs(databaseName, notebookId),
    enabled: !!databaseName && notebookId > 0,
    placeholderData: previous => previous,
  });
  return {
    outputs: query.data ?? EMPTY_OUTPUTS,
    ready: query.isSuccess && !query.isPlaceholderData,
  };
}

import useSettingStore from "@/stores/useSettingStore";
import { useDatabaseCommands, useDatabaseConnectionId } from "@/hooks/useDatabaseCommands";
import { useActiveDatabaseQuery, useDatabaseQuery } from "@/hooks/useDatabaseQuery";
import { databaseQueryKey } from "@/services/command-context";
/**
 * 项目页数据源：学习驾驶舱 + 网格 / 列表排布。
 * - 列表：getProjectList 全量轻表（项目数量级小，无分页窗口），合并条目计数与打开记录；
 * - 变更（置顶/归档/编辑/新建/删除）后整域失效重拉；打开记录只失效 open-states；
 * - 摘要与相对时间是渲染派生，不落库。
 */

import { useCallback, useEffect, useMemo } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { Descendant } from "slate";
import {
  getProjectList,
  getProjectItemCounts,
  getProjectOpenStates,
  getProjectById,
  createProject,
  updateProject,
  deleteProject,
  recordProjectOpen,
} from "@/commands/project";
import { getAllWhiteboards } from "@/commands/white-board";
import type { Whiteboard } from "@/types";
import type { Project, ProjectOpenState, UpdateProject } from "@/types/project";
import type { ProjectPageItem } from "./types";

const projectCommands = {
  getProjectById,
  createProject,
  updateProject,
  deleteProject,
  recordProjectOpen,
};
const databaseReads = {
  getProjectList,
  getProjectItemCounts,
  getProjectOpenStates,
  getProjectById,
  getAllWhiteboards,
};

/* ---------- 查询 ---------- */

/** 条目计数（含文档树深层节点——projects 数组逐层登记，主进程聚合命令一次拉全量映射）。
 *  独立 queryKey 供列表与详情页共用；["projects"] 前缀失效随域变更一并重拉 */
const EMPTY_COUNTS: Record<number, number> = {};

function useProjectItemCounts(): {
  counts: Record<number, number>;
} {
  const query = useActiveDatabaseQuery(databaseReads, {
    queryKey: ["projects", "item-counts"],
    queryFn: commands => commands.getProjectItemCounts(),
    staleTime: 60_000,
    refetchOnWindowFocus: true,
  });
  /* 空值兜底用模块级常量：?? {} 每次渲染新建引用会击穿下游 useMemo deps 链 */
  return { counts: query.data ?? EMPTY_COUNTS };
}

/** 打开记录（最近打开 + 上次停留的文档）：独立 key，详情页记录后只失效这一项 */
const projectOpenStatesKey = ["projects", "open-states"] as const;
const EMPTY_OPEN_STATES: Record<number, ProjectOpenState> = {};

function useProjectOpenStates(): {
  openStates: Record<number, ProjectOpenState>;
} {
  const query = useActiveDatabaseQuery(databaseReads, {
    queryKey: projectOpenStatesKey,
    queryFn: commands => commands.getProjectOpenStates(),
    staleTime: 60_000,
    refetchOnWindowFocus: true,
  });
  return { openStates: query.data ?? EMPTY_OPEN_STATES };
}

/** 详情页记录打开：项目存在时，进入项目或切换文档各记一次 */
export function useRecordProjectOpen(
  projectId: number,
  itemId: number | undefined,
  ready: boolean
) {
  const database = useSettingStore(state => state.setting.database.active);
  const { commands } = useDatabaseCommands(projectCommands, database);
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!ready) return;
    commands
      .recordProjectOpen(projectId, itemId)
      .then(() => queryClient.invalidateQueries({ queryKey: projectOpenStatesKey }))
      .catch(error => console.error("[projects] 记录打开失败", error));
  }, [projectId, itemId, ready, queryClient, commands]);
}

/** 详情域文档树缓存 key 前缀（完整 key 末位拼接 children 指纹，见 useProjectTreeData） */
export const projectTreeKey = (projectId: number) => ["projects", "tree", projectId] as const;

/** 原始项目列表（详情页项目切换下拉等，不装配计数） */
const EMPTY_PROJECTS: Project[] = [];

export function useProjectsList(): {
  projects: Project[];
} {
  const query = useActiveDatabaseQuery(databaseReads, {
    queryKey: ["projects", "list"],
    queryFn: commands => commands.getProjectList(),
    staleTime: 60_000,
    refetchOnWindowFocus: true,
  });
  return { projects: query.data ?? EMPTY_PROJECTS };
}

export function useProjectsSnapshot(): {
  projects: ProjectPageItem[];
  loading: boolean;
  refresh(): void;
} {
  const query = useActiveDatabaseQuery(databaseReads, {
    queryKey: ["projects", "list"],
    queryFn: commands => commands.getProjectList(),
    staleTime: 60_000,
    refetchOnWindowFocus: true,
  });
  const { counts } = useProjectItemCounts();
  const { openStates } = useProjectOpenStates();
  /* useMemo 稳定引用：下游 useMemo 派生（activeAll/状态栏读数）以本数组为 deps */
  const projects = useMemo(
    () =>
      (query.data ?? []).map(project => {
        const opened = openStates[project.id];
        return {
          ...project,
          itemCount: counts[project.id] ?? 0,
          openedAt: opened?.openedAt ?? null,
          lastItemId: opened?.itemId ?? null,
          lastItemTitle: opened?.itemTitle ?? null,
        };
      }),
    [query.data, counts, openStates]
  );
  return {
    projects,
    loading: query.isPending,
    refresh: () => void query.refetch(),
  };
}

/** 项目详情：按 id 拉单项目（详情工作台/壳层共用） */
export function useProjectDetail(id: number): {
  project: Project | null;
  loading: boolean;
  applyProject(project: Project): void;
  refresh(): void;
} {
  const queryClient = useQueryClient();
  const databaseName = useSettingStore(state => state.setting.database.active);
  const connectionId = useDatabaseConnectionId(databaseName);
  const queryKey = useMemo(
    () => databaseQueryKey(["projects", "detail", id, databaseName], connectionId),
    [id, databaseName, connectionId]
  );
  const query = useDatabaseQuery(
    databaseReads,
    { databaseName, connectionId },
    {
      queryKey,
      queryFn: commands => commands.getProjectById(id),
      enabled: Number.isFinite(id),
      staleTime: 60_000,
    }
  );
  const applyProject = useCallback(
    (next: Project) => {
      queryClient.setQueryData(queryKey, next);
    },
    [queryClient, queryKey]
  );
  const refresh = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey });
  }, [queryClient, queryKey]);
  return { project: query.data ?? null, loading: query.isPending, applyProject, refresh };
}

/* 详情侧关联数据源：文档树「关联白板」弹窗的全量轻表。
 * 空值兜底用模块级常量：?? [] 每次渲染新建引用会击穿下游 useMemo deps 链 */
const EMPTY_WHITEBOARDS: Whiteboard[] = [];

export function useProjectRefWhiteboards(): {
  whiteboards: Whiteboard[];
} {
  const query = useActiveDatabaseQuery(databaseReads, {
    queryKey: ["projects", "ref-white-boards"],
    queryFn: commands => commands.getAllWhiteboards(),
    staleTime: 60_000,
    refetchOnWindowFocus: true,
  });
  return { whiteboards: query.data ?? EMPTY_WHITEBOARDS };
}

/* ---------- 变更 ---------- */

/** 列表快照里已含全量字段，patch 后构造 UpdateProject（主进程自取 update_time） */
function toUpdate(project: Project, changes: Partial<Project>): UpdateProject {
  return { ...project, ...changes };
}

export interface CreateProjectInput {
  title: string;
  desc: Descendant[];
}

/** 项目域变更：操作后整域失效（列表 + 详情缓存一并重拉） */
export function useProjectMutations(): {
  create(input: CreateProjectInput): Promise<Project>;
  updateInfo(id: number, title: string, desc: Descendant[]): Promise<void>;
  togglePin(id: number, pinned: boolean): Promise<void>;
  setArchived(id: number, archived: boolean): Promise<void>;
  remove(id: number): Promise<void>;
} {
  const database = useSettingStore(state => state.setting.database.active);
  const { commands } = useDatabaseCommands(projectCommands, database);
  const queryClient = useQueryClient();
  const invalidate = () => void queryClient.invalidateQueries({ queryKey: ["projects"] });

  return {
    async create({ title, desc }) {
      const project = await commands.createProject({
        title,
        desc,
        children: [],
        archived: false,
        pinned: false,
      });
      invalidate();
      return project;
    },
    async updateInfo(id, title, desc) {
      const project = await commands.getProjectById(id);
      if (!project) return;
      await commands.updateProject(toUpdate(project, { title, desc }));
      invalidate();
    },
    async togglePin(id, pinned) {
      const project = await commands.getProjectById(id);
      if (!project) return;
      await commands.updateProject(toUpdate(project, { pinned }));
      invalidate();
    },
    async setArchived(id, archived) {
      const project = await commands.getProjectById(id);
      if (!project) return;
      // 归档即退出活跃空间，同时清置顶（hero/置顶段不再捞起）
      await commands.updateProject(
        toUpdate(project, { archived, pinned: archived ? false : project.pinned })
      );
      invalidate();
    },
    async remove(id) {
      await commands.deleteProject(id);
      invalidate();
    },
  };
}

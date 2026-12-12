import type { QueryClient } from "@tanstack/react-query";
import { getQueryClient } from "../../router/query/PageQueryProvider";
import * as tauri from "../tauri";
import type { DiaryEntry, Project } from "../../types";

/** 标签随共享正文传播，写入后同时刷新各实体和对话里的笔记回执。 */
export function invalidateNoteQueries(client: QueryClient = getQueryClient()) {
  for (const key of [
    "cards",
    "card-tags",
    "articles",
    "projects",
    "diary",
    "ai-note-result",
    "entity-context",
  ]) {
    void client.invalidateQueries({ queryKey: [key] });
  }
  void client.invalidateQueries({ queryKey: ["ai-chat", "approval"] });
  void client.invalidateQueries({ queryKey: ["home", "stats"] });
}

export async function readAllDiaryEntries(signal?: AbortSignal): Promise<DiaryEntry[]> {
  const pageSize = 100;
  const entries: DiaryEntry[] = [];
  for (;;) {
    signal?.throwIfAborted();
    const page = await tauri.diaryListEntries({ limit: pageSize, offset: entries.length });
    signal?.throwIfAborted();
    entries.push(...page);
    if (page.length < pageSize) return entries;
  }
}

export async function readAllProjects(signal?: AbortSignal): Promise<Project[]> {
  const projects: Project[] = [];
  for (;;) {
    signal?.throwIfAborted();
    const page = await tauri.projectList({ limit: 200, offset: projects.length });
    signal?.throwIfAborted();
    projects.push(...page.items);
    if (projects.length >= page.total || page.items.length === 0) return projects;
  }
}

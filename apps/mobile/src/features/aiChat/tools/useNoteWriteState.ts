import { useRef, useState } from "react";
import { useMemoizedFn } from "ahooks";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import * as tauri from "../../../services/tauri";
import { activeDatabase } from "../../../services/database-runtime";
import {
  assertContentWriteContext,
  captureContentWriteContext,
  type ContentWriteContext,
} from "../../../services/content-write-context";
import { pickPresetColor } from "../../diary/DiaryTagSheets";
import { useDiaryStore } from "../../diary/store/useDiaryStore";
import { invalidateNoteQueries } from "../../../services/aiChat/noteQueries";

export interface NoteWriteTarget {
  kind: "card" | "diary" | "article" | "project-item";
  cardId?: number;
  diaryId?: number;
  segmentId?: number;
  articleId?: number;
  projectItemId?: number;
  projectId?: number;
  parentId?: number;
  contentId?: number;
  date?: string;
}

interface NoteState {
  tags: string[];
  undoAvailable?: boolean;
}

async function scopedCall<T>(context: ContentWriteContext, call: () => Promise<T>): Promise<T> {
  assertContentWriteContext(context);
  const result = await call();
  assertContentWriteContext(context);
  return result;
}

async function readNote(
  target: NoteWriteTarget,
  context: ContentWriteContext
): Promise<NoteState | null> {
  const {
    cardId,
    articleId,
    projectItemId,
    projectId,
    parentId,
    diaryId,
    segmentId,
    date,
    contentId,
    kind,
  } = target;
  if (kind === "card" && cardId) {
    try {
      const card = await scopedCall(context, () => tauri.getCardDetail(cardId, context));
      return contentId && card.contentId !== contentId ? null : { tags: card.tags };
    } catch (error) {
      if (String(error).includes("CARD_NOT_FOUND")) return null;
      throw error;
    }
  }
  if (kind === "article" && articleId) {
    try {
      const article = await scopedCall(context, () => tauri.articleGet(articleId, context));
      return contentId && article.contentId !== contentId ? null : { tags: article.tags };
    } catch (error) {
      if (String(error).includes("ARTICLE_NOT_FOUND")) return null;
      throw error;
    }
  }
  if (kind === "project-item" && projectItemId) {
    const items = await scopedCall(context, () => tauri.projectItemList(context));
    const item = items.find(entry => entry.id === projectItemId);
    if (!item) return null;
    if (contentId && item.contentId !== contentId) return null;
    let undoAvailable = false;
    if (projectId && item.projects.includes(projectId) && parentId !== undefined) {
      if (parentId === 0) {
        const project = await scopedCall(context, () => tauri.projectGet(projectId, context));
        undoAvailable = project.children.includes(item.id);
      } else {
        const parent = items.find(entry => entry.id === parentId);
        undoAvailable = Boolean(
          parent?.projects.includes(projectId) && parent.children.includes(item.id)
        );
      }
    }
    return { tags: item.tags ?? [], undoAvailable };
  }
  if (kind === "diary" && date && diaryId && segmentId) {
    const entry = await scopedCall(context, () =>
      tauri.diaryGetEntry({ type: "daily", date: date }, context)
    );
    if (entry?.id !== diaryId) return null;
    const segment = entry.segments.find(item => item.id === segmentId);
    return !segment || (contentId && segment.contentId !== contentId)
      ? null
      : { tags: segment.tags };
  }
  return null;
}

export function useNoteWriteState(target: NoteWriteTarget) {
  const client = useQueryClient();
  const database = activeDatabase();
  const queryKey = ["ai-note-result", database, target] as const;
  const available =
    target.kind === "card"
      ? Boolean(target.cardId)
      : target.kind === "article"
        ? Boolean(target.articleId)
        : target.kind === "project-item"
          ? Boolean(target.projectItemId)
          : Boolean(target.diaryId && target.segmentId && target.date);
  const query = useQuery({
    queryKey,
    queryFn: async () => readNote(target, await captureContentWriteContext(database)),
    enabled: available,
    staleTime: 0,
    refetchOnMount: "always",
    retry: false,
  });
  const [busy, setBusy] = useState<"tags" | "undo" | null>(null);
  const busyRef = useRef(false);
  const refresh = useMemoizedFn(() =>
    client.fetchQuery({
      queryKey,
      queryFn: async () => readNote(target, await captureContentWriteContext(database)),
      staleTime: 0,
    })
  );
  const mutate = useMemoizedFn(async (operation: "tags" | "undo", tags: string[] = []) => {
    const { cardId, articleId, projectItemId, projectId, parentId, diaryId, segmentId, kind } =
      target;
    if (!available) return false;
    if (busyRef.current) return null;
    busyRef.current = true;
    setBusy(operation);
    let context: ContentWriteContext | undefined;
    try {
      context = await captureContentWriteContext(database);
      const scope = context;
      const current = await scopedCall(scope, () => readNote(target, scope));
      if (!current || (operation === "undo" && current.undoAvailable === false)) return false;
      let nextState: NoteState | null;
      if (kind === "card" && cardId) {
        if (operation === "undo") {
          await scopedCall(scope, () => tauri.deleteCard(cardId, scope));
          nextState = null;
        } else {
          const card = await scopedCall(scope, () =>
            tauri.updateCardTags({ id: cardId, tags }, scope)
          );
          nextState = { tags: card.tags };
        }
      } else if (kind === "article" && articleId) {
        if (operation === "undo") {
          await scopedCall(scope, () => tauri.articleDelete(articleId, scope));
          nextState = null;
        } else {
          const article = await scopedCall(scope, () =>
            tauri.articleUpdate({ id: articleId, tags }, scope)
          );
          nextState = { tags: article.tags };
        }
      } else if (kind === "project-item" && projectItemId) {
        if (operation === "undo" && projectId && parentId !== undefined) {
          const result = await scopedCall(scope, () =>
            tauri.projectItemRemoveAt(
              {
                projectId,
                parentId,
                documentId: projectItemId,
              },
              scope
            )
          );
          nextState = result.stillMounted ? await readNote(target, scope) : null;
        } else {
          await scopedCall(scope, () =>
            tauri.projectItemUpdate({ id: projectItemId, tags }, scope)
          );
          nextState = { ...current, tags };
        }
      } else if (diaryId && segmentId) {
        if (operation === "undo") {
          const entry = await scopedCall(scope, () =>
            tauri.diaryDeleteSegment(diaryId, segmentId, scope)
          );
          useDiaryStore.getState().syncEntry(diaryId, entry);
          nextState = null;
        } else {
          const settings = await scopedCall(scope, () => tauri.diaryGetTagSettings(scope));
          const known = new Set(settings.map(item => item.name));
          for (const name of tags) {
            if (!known.has(name)) {
              await scopedCall(scope, () =>
                tauri.diaryUpsertTagSetting({ name, color: pickPresetColor(name) }, scope)
              );
              known.add(name);
            }
          }
          const entry = await scopedCall(scope, () =>
            tauri.diaryUpdateTags({ segmentId, tags }, scope)
          );
          useDiaryStore.getState().syncEntry(entry.id, entry);
          const segment = entry.segments.find(item => item.id === segmentId);
          nextState = segment ? { tags: segment.tags } : null;
        }
      } else {
        return false;
      }
      await scopedCall(scope, () => client.cancelQueries({ queryKey }));
      client.setQueryData(queryKey, nextState);
      return true;
    } catch (error) {
      if (!context) throw error;
      assertContentWriteContext(context);
      try {
        if ((await readNote(target, context)) === null) return false;
      } catch (refreshError) {
        console.warn("[ai-note-result] 写入失败后重读笔记失败", refreshError);
      }
      throw error;
    } finally {
      if (context) {
        try {
          assertContentWriteContext(context);
          invalidateNoteQueries(client);
        } catch {
          // 失效操作不能刷新另一个资料库的视图。
        }
      }
      busyRef.current = false;
      setBusy(null);
    }
  });
  return {
    tags: query.data?.tags,
    removed: query.data === null,
    ready: available && !!query.data && !query.isError,
    canUndo: available && !!query.data && !query.isError && query.data.undoAvailable !== false,
    failed: query.isError,
    busy,
    refresh,
    saveTags: (tags: string[]) => mutate("tags", tags),
    undo: () => mutate("undo"),
  };
}

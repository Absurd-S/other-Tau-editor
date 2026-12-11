import { useRef, useState } from "react";
import { useMemoizedFn } from "ahooks";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import * as tauri from "../../../services/tauri";
import { activeDatabase } from "../../../services/database-runtime";
import { pickPresetColor } from "../../diary/DiaryTagSheets";
import { useDiaryStore } from "../../diary/store/useDiaryStore";

export interface NoteWriteTarget {
  kind: "card" | "diary";
  cardId?: number;
  diaryId?: number;
  segmentId?: number;
  contentId?: number;
  date?: string;
}

interface NoteState {
  tags: string[];
}

async function readNote(target: NoteWriteTarget): Promise<NoteState | null> {
  if (target.kind === "card" && target.cardId) {
    try {
      const card = await tauri.getCardDetail(target.cardId);
      return target.contentId && card.contentId !== target.contentId ? null : { tags: card.tags };
    } catch (error) {
      if (String(error).includes("CARD_NOT_FOUND")) return null;
      throw error;
    }
  }
  if (target.kind === "diary" && target.date && target.diaryId && target.segmentId) {
    const entry = await tauri.diaryGetEntry({ type: "daily", date: target.date });
    if (entry?.id !== target.diaryId) return null;
    const segment = entry.segments.find(item => item.id === target.segmentId);
    return !segment || (target.contentId && segment.contentId !== target.contentId)
      ? null
      : { tags: segment.tags };
  }
  return null;
}

export function useNoteWriteState(target: NoteWriteTarget) {
  const client = useQueryClient();
  const queryKey = ["ai-note-result", activeDatabase(), target] as const;
  const available =
    target.kind === "card"
      ? Boolean(target.cardId)
      : Boolean(target.diaryId && target.segmentId && target.date);
  const query = useQuery({
    queryKey,
    queryFn: () => readNote(target),
    enabled: available,
    staleTime: 0,
    refetchOnMount: "always",
    retry: false,
  });
  const [busy, setBusy] = useState<"tags" | "undo" | null>(null);
  const busyRef = useRef(false);
  const refresh = useMemoizedFn(() =>
    client.fetchQuery({ queryKey, queryFn: () => readNote(target), staleTime: 0 })
  );
  const invalidate = () => {
    const keys =
      target.kind === "card"
        ? [["cards"], ["card-tags"], ["home", "stats"]]
        : [["diary"], ["home", "stats"]];
    for (const key of keys) void client.invalidateQueries({ queryKey: key });
  };
  const mutate = useMemoizedFn(async (operation: "tags" | "undo", tags: string[] = []) => {
    if (!available) return false;
    if (busyRef.current) return null;
    busyRef.current = true;
    setBusy(operation);
    try {
      if (!(await refresh())) return false;
      let nextState: NoteState | null;
      if (target.kind === "card" && target.cardId) {
        if (operation === "undo") {
          await tauri.deleteCard(target.cardId);
          nextState = null;
        } else {
          const card = await tauri.updateCardTags({ id: target.cardId, tags });
          nextState = { tags: card.tags };
        }
      } else if (target.diaryId && target.segmentId) {
        if (operation === "undo") {
          const entry = await tauri.diaryDeleteSegment(target.diaryId, target.segmentId);
          useDiaryStore.getState().syncEntry(target.diaryId, entry);
          nextState = null;
        } else {
          const settings = await tauri.diaryGetTagSettings();
          const known = new Set(settings.map(item => item.name));
          for (const name of tags) {
            if (!known.has(name)) {
              await tauri.diaryUpsertTagSetting({ name, color: pickPresetColor(name) });
              known.add(name);
            }
          }
          const entry = await tauri.diaryUpdateTags({ segmentId: target.segmentId, tags });
          useDiaryStore.getState().syncEntry(entry.id, entry);
          const segment = entry.segments.find(item => item.id === target.segmentId);
          nextState = segment ? { tags: segment.tags } : null;
        }
      } else {
        return false;
      }
      await client.cancelQueries({ queryKey });
      client.setQueryData(queryKey, nextState);
      return true;
    } catch (error) {
      try {
        if ((await refresh()) === null) return false;
      } catch (refreshError) {
        console.warn("[ai-note-result] 写入失败后重读笔记失败", refreshError);
      }
      throw error;
    } finally {
      invalidate();
      busyRef.current = false;
      setBusy(null);
    }
  });
  return {
    tags: query.data?.tags,
    removed: query.data === null,
    ready: available && !!query.data && !query.isError,
    failed: query.isError,
    busy,
    refresh,
    saveTags: (tags: string[]) => mutate("tags", tags),
    undo: () => mutate("undo"),
  };
}

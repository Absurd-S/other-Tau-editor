import { useWalkKinds } from "@tau/shared/src/hooks/useWalkKinds";
import { loadWalkPrefs } from "./prefs";
import { useSyncExternalStore } from "react";
import {
  databaseReplacementState,
  subscribeDatabaseReplacement,
} from "../../services/database-runtime";
import { useLocalDay } from "../../hooks/useLocalDay";
import { useQuery } from "@tanstack/react-query";
import * as tauri from "../../services/tauri";
import type { WalkRef } from "../../services/tauri";
import { getTodayDateKey } from "../diary/feedUtils";

export function useWalkLibrary() {
  return useSyncExternalStore(subscribeDatabaseReplacement, databaseReplacementState);
}

export const walkKeys = {
  all: (database: string) => ["walk", database] as const,
  dailyDeck: (database: string, date: string, kinds: tauri.WalkRefKind[]) =>
    [
      "walk",
      database,
      databaseReplacementState(database).version,
      "daily-deck",
      date,
      kinds,
    ] as const,
  neighbors: (database: string, ref: WalkRef) =>
    [
      "walk",
      database,
      databaseReplacementState(database).version,
      "neighbors",
      ref.kind,
      ref.id,
    ] as const,
};

export function useTodayWalkDeck(database: string) {
  const replacement = useWalkLibrary();
  useLocalDay();
  const date = getTodayDateKey();
  const kinds = useWalkKinds(loadWalkPrefs);
  const queryKey = walkKeys.dailyDeck(database, date, kinds);
  const query = useQuery({
    queryKey,
    // 不同范围共用同一份翻牌进度，切回旧范围时重新读库。
    gcTime: 0,
    enabled: Boolean(database && !replacement.active),
    networkMode: "always",
    staleTime: 60_000,
    queryFn: () => tauri.randomWalkDailyDeck(database, date, kinds),
  });
  return { date, kinds, queryKey, deck: query.data ?? null, isLoading: query.isPending };
}

export function useWalkNeighbors(database: string, ref: WalkRef | null) {
  return useQuery({
    queryKey: ref ? walkKeys.neighbors(database, ref) : ["walk", database, "neighbors", "idle"],
    enabled: Boolean(database && ref),
    networkMode: "always",
    staleTime: 60_000,
    queryFn: () => (ref ? tauri.randomWalkNeighbors(database, ref) : Promise.resolve([])),
  });
}

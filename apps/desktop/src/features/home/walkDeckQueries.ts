/**
 * 今日页「今日漫步」牌堆数据：每天一份固定牌堆（stale 偏好抽取），翻完即止。
 * queryKey 带本地日期，跨零点换 key 自然取新一天的牌；翻牌与重抽由 WalkDeckPanel
 * 乐观写回本缓存（setQueryData），落库走 daily-advance / daily-reroll。
 */

import { useWalkKinds } from "@tau/shared/src/hooks/useWalkKinds";
import { readWalkPrefs } from "@/features/walk/prefs";
import useSettingStore from "@/stores/useSettingStore";
import { useDatabaseCommands } from "@/hooks/useDatabaseCommands";
import { useDatabaseQuery } from "@/hooks/useDatabaseQuery";
import { databaseQueryKey } from "@/services/command-context";
import {
  getRandomWalkDailyDeck,
  advanceRandomWalkDailyDeck,
  markRandomWalkSeen,
  muteRandomWalk,
  rerollRandomWalkDailyDeck,
} from "@/commands/random-walk";
const walkCommands = {
  getRandomWalkDailyDeck,
  advanceRandomWalkDailyDeck,
  markRandomWalkSeen,
  muteRandomWalk,
  rerollRandomWalkDailyDeck,
};
import { dateStr } from "@/utils/statistic";

/** 牌堆缓存键（含本地日期 YYYY-MM-DD，供组件侧 setQueryData 定位同一份缓存） */
export function walkDeckKey(date: string) {
  return ["home", "walk-deck", date] as const;
}

export function useTodayWalkDeck() {
  const databaseName = useSettingStore(state => state.setting.database.active);
  const { commands, connectionId } = useDatabaseCommands(walkCommands, databaseName);
  // 每次 render 重算当天日期：跨零点后 key 变化，自然切到新一天的牌
  const date = dateStr(Date.now());
  const kinds = useWalkKinds(readWalkPrefs);
  const key = databaseQueryKey([...walkDeckKey(date), databaseName, kinds], connectionId);
  const query = useDatabaseQuery(
    walkCommands,
    { databaseName, connectionId },
    {
      queryKey: key,
      // 不同范围共用同一份翻牌进度，切回旧范围时重新读库。
      gcTime: 0,
      queryFn: bound => bound.getRandomWalkDailyDeck({ date, kinds }),
      refetchOnWindowFocus: true,
    }
  );
  return { date, kinds, key, commands, deck: query.data ?? null, loading: query.isPending };
}

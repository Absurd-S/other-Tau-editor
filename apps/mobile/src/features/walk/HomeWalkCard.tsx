// 首页「顺便看看」克制轻回顾入口：单卡带首句摘要与今日 5 张进度，
// 零内嵌深色凹槽（纸内微标统一用 bg-hover），空池时整块隐藏。

import { useRef } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ArrowRight, ChevronRight, Footprints } from "lucide-react";
import * as tauri from "../../services/tauri";
import { getTodayDateKey } from "../diary/feedUtils";
import { readingMinutes } from "../../utils/formatTime";
import { toast } from "../../components/toast";
import { useMobileWalkI18n } from "./i18n";
import { useTodayWalkDeck, walkKeys } from "./queries";
import { walkRefKey } from "./prefs";
import { formatWalkTitle, formatWalkShortWhy, WALK_KIND_VISUAL } from "./walkMeta";

const LONG_WORDS_THRESHOLD = 600;

type HomeWalkCardProps = {
  database: string;
  onOpenWalk: (from?: string) => void;
};

export function HomeWalkCard({ database, onOpenWalk }: HomeWalkCardProps) {
  const i18n = useMobileWalkI18n();
  const { t, locale } = i18n;
  const queryClient = useQueryClient();
  const { date, deck, isLoading } = useTodayWalkDeck(database);
  const busy = useRef(false);
  const items = deck?.items ?? [];
  const total = items.length;
  const cursor = Math.min(deck?.cursor ?? 0, total);
  const done = total > 0 && cursor >= total;
  const current = done ? null : (items[cursor] ?? null);

  const queryKey = walkKeys.dailyDeck(database, date);
  const mutation = useMutation({
    networkMode: "always",
    scope: { id: JSON.stringify(queryKey) },
    mutationFn: async ({
      library,
      snapshot,
    }: {
      library: string;
      snapshot: tauri.WalkDailyDeck;
    }) => {
      const day = snapshot.date;
      const key = walkKeys.dailyDeck(library, day);
      await queryClient.cancelQueries({ queryKey: key });
      if (day !== getTodayDateKey() || queryClient.getQueryData(key) !== snapshot)
        throw new Error("WALK_DECK_CHANGED");
      const target = snapshot.items[snapshot.cursor];
      let next: tauri.WalkDailyDeck;
      if (target) {
        await tauri.randomWalkDailyAdvance(library, day, snapshot.cursor + 1, target.ref);
        next = { ...snapshot, cursor: snapshot.cursor + 1 };
      } else {
        next = await tauri.randomWalkDailyReroll(library, day);
      }
      await queryClient.cancelQueries({ queryKey: key });
      queryClient.setQueryData(key, next);
      return next;
    },
  });

  const updateDeck = async () => {
    if (busy.current || !deck || date !== getTodayDateKey()) return;
    busy.current = true;
    try {
      const next = await mutation.mutateAsync({ library: database, snapshot: deck });
      if (done && date === getTodayDateKey()) {
        toast(
          next.items.length
            ? { type: "success", text: t("toast.rerolled") }
            : { type: "info", text: t("toast.noNewItems") }
        );
      }
    } catch {
      toast({ type: "error", text: t(done ? "toast.rerollFailed" : "toast.advanceFailed") });
      await queryClient.invalidateQueries({ queryKey });
    } finally {
      busy.current = false;
    }
  };

  if (isLoading || total === 0) return null;

  if (done) {
    return (
      <section className="mt-6" aria-label={t("home.kicker")}>
        <div className="bg-surface rounded-card shadow-card pop-in flex items-center gap-2.5 px-4 py-3">
          <Footprints size={16} className="text-accent shrink-0" strokeWidth={2} aria-hidden />
          <span className="text-ink-2 min-w-0 flex-1 truncate text-[13px] font-semibold">
            {t("home.done", { count: total })}
          </span>
          <button
            type="button"
            disabled={mutation.isPending}
            onClick={() => void updateDeck()}
            className="border-line-1 text-ink-2 active:bg-hover h-7 shrink-0 rounded-full border px-2.5 text-[11.5px] font-bold transition-colors disabled:opacity-45"
          >
            {t("home.reroll")}
          </button>
          <button
            type="button"
            onClick={() => onOpenWalk()}
            className="bg-accent-soft text-accent-text inline-flex h-7 shrink-0 items-center gap-0.5 rounded-full px-2.5 text-[11.5px] font-bold transition-transform active:scale-95"
          >
            <span>{t("home.openWalk")}</span>
            <ChevronRight size={13} strokeWidth={2.2} aria-hidden />
          </button>
        </div>
      </section>
    );
  }

  if (!current) return null;

  const kindVisual = WALK_KIND_VISUAL[current.ref.kind];
  const KindIcon = kindVisual.icon;
  const shortWhy = formatWalkShortWhy(current, i18n);
  const isLong = current.words >= LONG_WORDS_THRESHOLD;

  return (
    <section className="mt-6" aria-label={t("home.kicker")}>
      <div className="bg-surface rounded-card shadow-card border-line-1 pop-in border px-4 pt-3.5 pb-3">
        <div className="mb-2 flex items-center gap-1.5">
          <span className="text-accent-text inline-flex items-center gap-1 text-[11.5px] font-bold">
            <Footprints size={13} strokeWidth={2.1} aria-hidden />
            {t("home.kicker")}
          </span>
          <span className="text-ink-3 text-[11px]">·</span>
          <span className="text-ink-2 min-w-0 truncate text-[11.5px] font-semibold">
            {shortWhy}
          </span>
          <span className="bg-hover text-ink-2 ml-auto shrink-0 rounded-full px-2 py-0.5 text-[11px] font-bold tabular-nums">
            {t("home.progress", {
              current: (cursor + 1).toLocaleString(locale),
              total: total.toLocaleString(locale),
            })}
          </span>
        </div>

        <button
          type="button"
          onClick={() => onOpenWalk(walkRefKey(current.ref))}
          className="block w-full pb-2.5 text-left"
        >
          <div className="text-ink-1 mobile-reading-font truncate text-[15px] leading-snug font-bold">
            {formatWalkTitle(current, i18n)}
          </div>
          {current.firstLine ? (
            <p className="mobile-reading-font text-ink-2 mt-1 truncate text-[13px] leading-relaxed">
              {current.firstLine}
            </p>
          ) : null}
        </button>

        <div className="border-line-2 flex items-center justify-between gap-2 border-t pt-2.5">
          <span
            className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-bold ${kindVisual.chipClass}`}
          >
            <KindIcon size={11.5} strokeWidth={2} aria-hidden />
            <span>{t(kindVisual.labelKey)}</span>
            {isLong ? (
              <span className="opacity-80">
                · {t("home.readMinutes", { minutes: readingMinutes(current.words) })}
              </span>
            ) : null}
          </span>

          <button
            type="button"
            disabled={mutation.isPending}
            onClick={() => void updateDeck()}
            className="bg-accent-soft text-accent-text inline-flex h-7 items-center gap-1 rounded-full px-3 text-[11.5px] font-bold transition-transform active:scale-95"
          >
            <span>{cursor === total - 1 ? t("home.finish") : t("home.next")}</span>
            <ArrowRight size={12.5} strokeWidth={2.2} aria-hidden />
          </button>
        </div>
      </div>
    </section>
  );
}

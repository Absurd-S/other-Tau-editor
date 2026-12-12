import { useEffect, useRef, useState } from "react";
import { useMemoizedFn } from "ahooks";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "../../components/toast";
import * as tauri from "../../services/tauri";
import type { WalkItem, WalkNeighbor, WalkRef } from "../../services/tauri";
import { subscribeContentUpdateAll } from "../cards/contentSyncBus";
import { getContentLength } from "../cards/editorContentUtils";
import { richTextPlainText } from "../../utils/richTextText";
import { getTodayDateKey } from "../diary/feedUtils";
import type { useMobileWalkI18n } from "./i18n";
import { loadWalkPrefs, parseWalkRefKey, saveWalkPrefs, walkRefKey, type WalkPrefs } from "./prefs";
import { walkKeys } from "./queries";
import { formatWalkTitle } from "./walkMeta";

const PREVIEW_RADIUS = 2;
const MAX_PREVIEW_BLOCKS = 16;
type WalkVia = { type: "start" | "pick" } | { type: "neighbor"; label: string };

export interface WalkStep {
  key: number;
  item: WalkItem;
  via: WalkVia;
  unloaded?: boolean;
}

interface Session {
  trail: WalkStep[];
  trailIndex: number;
  preview: WalkStep | null;
  prefs: WalkPrefs;
  loading: boolean;
  failed: boolean;
}

async function pick(database: string, prefs: WalkPrefs, exclude: WalkRef[]) {
  const item = await tauri.randomWalkPick(database, { ...prefs, exclude });
  if (item || exclude.length <= 1) return item;
  return tauri.randomWalkPick(database, { ...prefs, exclude: exclude.slice(-1) });
}

export function useWalkSession(
  database: string,
  from: string | undefined,
  active: boolean,
  i18n: ReturnType<typeof useMobileWalkI18n>
) {
  const { t } = i18n;
  const queryClient = useQueryClient();
  const [session, setSession] = useState<Session>(() => ({
    trail: [],
    trailIndex: 0,
    preview: null,
    prefs: loadWalkPrefs(),
    loading: true,
    failed: false,
  }));
  const state = useRef(session);
  const serial = useRef(0);
  const generation = useRef(0);
  const pending = useRef<"next" | "mute" | "change" | null>(null);
  const prefetch = useRef<Promise<WalkStep | null> | null>(null);
  const currentStep = session.trail[session.trailIndex];

  const commit = useMemoizedFn((patch: Partial<Session>) => {
    state.current = { ...state.current, ...patch };
    setSession(state.current);
  });

  const makeStep = (item: WalkItem, via: WalkVia): WalkStep => ({
    key: ++serial.current,
    item,
    via,
  });
  const cancelPending = useMemoizedFn(() => {
    generation.current++;
    pending.current = null;
  });

  // 导航共用同一个代次，回退、跳转和切换页面都会使未完成的读取失效。
  const run = useMemoizedFn(
    async (type: NonNullable<typeof pending.current>, load: () => Promise<() => void>) => {
      if (!active || pending.current === "mute" || (type === "next" && pending.current)) return;
      const request = ++generation.current;
      pending.current = type;
      try {
        const apply = await load();
        if (request !== generation.current) return;
        pending.current = null;
        apply();
      } catch {
        if (request !== generation.current) return;
        pending.current = null;
        if (!state.current.trail.length) commit({ loading: false, failed: true });
        toast({
          type: "error",
          text: t(type === "mute" ? "toast.muteFailed" : "toast.loadFailed"),
        });
      }
    }
  );

  // 足迹保留标题和来源，远离当前页的步骤释放正文，回到该处时按引用重读。
  const jump = useMemoizedFn((trailIndex: number, trail: WalkStep[] = state.current.trail) => {
    const target = trail[trailIndex];
    if (pending.current === "mute" || !target) return;
    const move = (loaded: WalkStep, source = trail) => {
      cancelPending();
      prefetch.current = null;
      const steps = source.map((step, index) => {
        if (index === trailIndex) return loaded;
        if (step.unloaded || Math.abs(index - trailIndex) <= PREVIEW_RADIUS) return step;
        return {
          ...step,
          unloaded: true,
          item: {
            ...step.item,
            content: null,
            paragraphs: [],
            note: null,
            excerpt: null,
            tags: [],
          },
        };
      });
      commit({ trail: steps, trailIndex, preview: null, loading: false, failed: false });
    };
    if (!target.unloaded) return move(target);
    return run("change", async () => {
      const latest = await tauri.randomWalkGet(database, target.item.ref);
      if (!latest) throw new Error("WALK_ITEM_MISSING");
      return () =>
        move(
          { ...target, unloaded: false, item: { ...latest, reason: target.item.reason } },
          state.current.trail[trailIndex]?.key === target.key ? state.current.trail : trail
        );
    });
  });

  const append = (step: WalkStep) => {
    const { trail, trailIndex } = state.current;
    const branch = [...trail.slice(0, trailIndex + 1), step];
    jump(branch.length - 1, branch);
  };

  const boot = useMemoizedFn(() =>
    run("change", async () => {
      commit({ loading: true, failed: false });
      const target = parseWalkRefKey(from);
      const initial = target ? await tauri.randomWalkGet(database, target) : null;
      const item = initial ?? (await pick(database, state.current.prefs, []));
      return () => {
        if (item) append(makeStep(item, { type: "start" }));
        else commit({ loading: false });
      };
    })
  );

  const requestPreview = useMemoizedFn(() => {
    if (prefetch.current) return prefetch.current;
    const { prefs, trail } = state.current;
    const request = pick(
      database,
      prefs,
      trail.slice(-12).map(step => step.item.ref)
    ).then(item => {
      const step = item ? makeStep(item, { type: "pick" }) : null;
      if (request === prefetch.current) commit({ preview: step });
      return step;
    });
    prefetch.current = request;
    void request.catch(() => {
      if (request === prefetch.current) prefetch.current = null;
    });
    return request;
  });

  const goNext = useMemoizedFn(() => {
    const { trail, trailIndex } = state.current;
    if (!trail.length || pending.current) return;
    if (trailIndex + 1 < trail.length) return jump(trailIndex + 1);
    return run("next", async () => {
      const step = await requestPreview();
      return () => {
        if (step) append(state.current.preview ?? step);
        else {
          prefetch.current = null;
          toast({ type: "info", text: t("toast.noNext") });
        }
      };
    });
  });

  const goPrev = useMemoizedFn(() => {
    if (state.current.trailIndex === 0) {
      if (pending.current && pending.current !== "mute") cancelPending();
      toast({ type: "info", text: t("step.firstHint") });
      return;
    }
    return jump(state.current.trailIndex - 1);
  });

  const followNeighbor = (neighbor: WalkNeighbor) =>
    run("change", async () => {
      const loaded = await tauri.randomWalkGet(database, neighbor.ref);
      if (!loaded || !currentStep) throw new Error("WALK_NEIGHBOR_MISSING");
      const title = formatWalkTitle(currentStep.item, i18n);
      const short = title.length > 14 ? title.slice(0, 14) + "…" : title;
      const label =
        neighbor.relation === "link"
          ? t("why.neighborLink", { title: short })
          : t("why.neighborTag", { title: short, tag: neighbor.sharedTag ?? "" });
      return () => append(makeStep(loaded, { type: "neighbor", label }));
    });

  const handleApplyPrefs = (prefs: WalkPrefs) =>
    run("change", async () => {
      const next = await pick(database, prefs, currentStep ? [currentStep.item.ref] : []);
      const item =
        next ??
        (currentStep && prefs.kinds.includes(currentStep.item.ref.kind)
          ? await tauri.randomWalkGet(database, currentStep.item.ref)
          : null);
      return () => {
        try {
          saveWalkPrefs(prefs);
        } catch {
          toast({ type: "error", text: t("toast.prefsFailed") });
          return;
        }
        prefetch.current = null;
        if (item) {
          commit({ prefs });
          if (next) append(makeStep(item, { type: "pick" }));
          else jump(state.current.trailIndex);
        } else {
          commit({
            prefs,
            preview: null,
            loading: false,
            failed: false,
            trail: [],
            trailIndex: 0,
          });
        }
        toast({ type: "success", text: t("toast.prefsApplied") });
      };
    });

  const handleMuteCurrent = () =>
    run("mute", async () => {
      const ref = currentStep.item.ref;
      await tauri.randomWalkMute(database, ref);
      void queryClient.invalidateQueries({ queryKey: walkKeys.all(database) });
      return () => {
        toast({ type: "success", text: t("toast.muted") });
        const { trail, trailIndex, preview } = state.current;
        const keep = (step: WalkStep) => walkRefKey(step.item.ref) !== walkRefKey(ref);
        const remaining = trail.filter(keep);
        const position = trail.slice(0, trailIndex).filter(keep).length;
        if (position === remaining.length && preview && keep(preview)) remaining.push(preview);
        prefetch.current = null;
        if (remaining.length) jump(Math.min(position, remaining.length - 1), remaining);
        else {
          commit({ trail: [], trailIndex: 0, preview: null });
          void boot();
        }
      };
    });

  const updateItems = useMemoizedFn((update: (item: WalkItem) => WalkItem) => {
    const { trail, preview } = state.current;
    const change = (step: WalkStep) => {
      if (step.unloaded) return step;
      const item = update(step.item);
      return item === step.item ? step : { ...step, item };
    };
    commit({ trail: trail.map(change), preview: preview && change(preview) });
  });

  // Activity 隐藏期间收不到同步事件，恢复后按访问顺序重读旧纸页。
  const stale = useRef(new Set<number>());
  const refresh = useMemoizedFn(() => {
    const { trail, trailIndex } = state.current;
    const step = trail[trailIndex];
    const request = generation.current;
    void tauri
      .randomWalkGet(database, step.item.ref)
      .then(latest => {
        if (generation.current !== request || state.current.trail[trailIndex] !== step) return;
        stale.current.delete(step.key);
        if (latest) {
          updateItems(item =>
            walkRefKey(item.ref) === walkRefKey(latest.ref)
              ? { ...latest, reason: item.reason }
              : item
          );
        } else {
          const remaining = state.current.trail.filter(
            s => walkRefKey(s.item.ref) !== walkRefKey(step.item.ref)
          );
          if (remaining.length) jump(Math.min(trailIndex, remaining.length - 1), remaining);
          else {
            commit({ trail: [], trailIndex: 0, preview: null });
            void boot();
          }
        }
      })
      .catch(() => {
        if (request === generation.current) toast({ type: "error", text: t("toast.loadFailed") });
      });
    void queryClient.invalidateQueries({ queryKey: walkKeys.neighbors(database, step.item.ref) });
  });

  useEffect(() => {
    if (!active || !database) return;
    const { trail, preview } = state.current;
    stale.current = new Set(trail.map(step => step.key));
    if (preview) stale.current.add(preview.key);
    if (!trail.length) void boot();
    return () => {
      cancelPending();
      prefetch.current = null;
    };
  }, [active, database, boot, cancelPending]);

  const key = currentStep?.key;
  useEffect(() => {
    if (active && key && stale.current.has(key)) refresh();
  }, [active, key, refresh]);

  useEffect(() => {
    if (!active || !key) return;
    let stopped = false;
    const { trail, trailIndex } = state.current;
    for (const index of [trailIndex - 1, trailIndex + 1]) {
      const step = trail[index];
      if (!step?.unloaded) continue;
      void tauri
        .randomWalkGet(database, step.item.ref)
        .then(item => {
          if (stopped || !item || state.current.trail[index] !== step) return;
          const next = state.current.trail.slice();
          next[index] = { ...step, unloaded: false, item: { ...item, reason: step.item.reason } };
          stale.current.delete(step.key);
          commit({ trail: next });
        })
        .catch(() => {
          // 预取失败仍保留引用，用户翻到该页时重新加载。
        });
    }
    return () => {
      stopped = true;
    };
  }, [active, key, database, commit]);

  useEffect(
    () =>
      subscribeContentUpdateAll(({ contentId, content, count, updateTime }) => {
        updateItems(item => {
          if (item.contentId !== contentId || (updateTime && updateTime < item.updateTime))
            return item;
          const firstLine = richTextPlainText(content.slice(0, 1)).slice(0, 120);
          const derived =
            item.ref.kind === "card" &&
            (!item.title || item.firstLine.startsWith(item.title.replace(/…$/, "")));
          return {
            ...item,
            paragraphs: [],
            content: content.slice(0, MAX_PREVIEW_BLOCKS),
            truncated: content.length > MAX_PREVIEW_BLOCKS,
            words: count ?? getContentLength(content),
            title: derived ? firstLine : item.title,
            firstLine,
            updateTime: updateTime ?? item.updateTime,
          };
        });
      }),
    [updateItems]
  );

  const kind = currentStep?.item.ref.kind;
  const id = currentStep?.item.ref.id;
  useEffect(() => {
    if (!active || !kind || !id) return;
    void tauri.randomWalkMarkSeen(database, { kind, id }, getTodayDateKey()).catch(() => {
      console.warn("漫步访问记录写入失败");
    });
  }, [active, database, kind, id]);

  useEffect(() => {
    if (active && key && session.trailIndex === session.trail.length - 1) void requestPreview();
  }, [active, key, session.trailIndex, session.trail.length, requestPreview]);

  return {
    ...session,
    currentStep,
    jump,
    boot,
    goNext,
    goPrev,
    handleApplyPrefs,
    followNeighbor,
    handleMuteCurrent,
    updateItems,
  };
}

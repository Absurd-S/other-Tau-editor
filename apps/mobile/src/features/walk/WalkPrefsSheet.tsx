// 漫步偏好浮层：统一暖纸分组列表（内容池 5 类 + 抽样倾向 3 项），平板下经 BottomSheet 自动居中。

import { useEffect, useState } from "react";
import { Check } from "lucide-react";
import { BottomSheet } from "../../components/BottomSheet";
import { toast } from "../../components/toast";
import type { WalkBias, WalkRefKind } from "../../services/tauri";
import { useMobileWalkI18n } from "./i18n";
import { ALL_WALK_KINDS, type WalkPrefs } from "./prefs";
import { WALK_KIND_VISUAL } from "./walkMeta";

const BIAS_OPTIONS: ReadonlyArray<{
  value: WalkBias;
  labelKey: "prefs.bias.stale" | "prefs.bias.on-this-day" | "prefs.bias.random";
  descKey: "prefs.bias.staleDesc" | "prefs.bias.on-this-dayDesc" | "prefs.bias.randomDesc";
}> = [
  { value: "stale", labelKey: "prefs.bias.stale", descKey: "prefs.bias.staleDesc" },
  {
    value: "on-this-day",
    labelKey: "prefs.bias.on-this-day",
    descKey: "prefs.bias.on-this-dayDesc",
  },
  { value: "random", labelKey: "prefs.bias.random", descKey: "prefs.bias.randomDesc" },
];

type WalkPrefsSheetProps = {
  open: boolean;
  value: WalkPrefs;
  onApply: (next: WalkPrefs) => void;
  onClose: () => void;
};

export function WalkPrefsSheet({ open, value, onApply, onClose }: WalkPrefsSheetProps) {
  const { t } = useMobileWalkI18n();
  const [kinds, setKinds] = useState<WalkRefKind[]>(value.kinds);
  const [bias, setBias] = useState<WalkBias>(value.bias);

  useEffect(() => {
    if (!open) return;
    setKinds(value.kinds);
    setBias(value.bias);
  }, [open, value]);

  const allSelected = kinds.length === ALL_WALK_KINDS.length;

  const toggleKind = (kind: WalkRefKind) => {
    if (kinds.includes(kind)) {
      if (kinds.length <= 1) {
        toast({ type: "info", text: t("toast.minOneKind") });
        return;
      }
      setKinds(prev => prev.filter(item => item !== kind));
    } else {
      setKinds(prev => [...prev, kind]);
    }
  };

  return (
    <BottomSheet open={open} title={t("prefs.title")} onClose={onClose}>
      <div className="space-y-4 pb-1">
        <div>
          <div className="mb-1.5 flex items-center justify-between px-0.5">
            <span className="text-ink-3 text-[12px] font-bold">{t("prefs.pool")}</span>
            {allSelected ? (
              <span className="text-ink-3 text-[11.5px] font-semibold tabular-nums">
                {t("prefs.allSelected", { count: ALL_WALK_KINDS.length })}
              </span>
            ) : (
              <button
                type="button"
                onClick={() => setKinds([...ALL_WALK_KINDS])}
                className="text-accent-text active:bg-accent-soft rounded-lg px-1.5 py-0.5 text-[12px] font-bold"
              >
                {t("prefs.selectAll")}
              </button>
            )}
          </div>

          <div className="bg-surface border-line-1 divide-line-2 divide-y overflow-hidden rounded-[15px] border">
            {ALL_WALK_KINDS.map(kind => {
              const visual = WALK_KIND_VISUAL[kind];
              const Icon = visual.icon;
              const active = kinds.includes(kind);
              return (
                <button
                  key={kind}
                  type="button"
                  role="checkbox"
                  aria-checked={active}
                  onClick={() => toggleKind(kind)}
                  className="active:bg-press hover:bg-hover flex min-h-[45px] w-full items-center gap-3 px-3.5 py-2 text-left transition-colors"
                >
                  <span
                    className={`grid h-7 w-7 shrink-0 place-items-center rounded-[9px] ${visual.chipClass}`}
                  >
                    <Icon size={15} strokeWidth={2} aria-hidden />
                  </span>
                  <span
                    className={`min-w-0 flex-1 truncate text-[14px] ${
                      active ? "text-ink-1 font-semibold" : "text-ink-2 font-medium"
                    }`}
                  >
                    {t(visual.labelKey)}
                  </span>
                  <span
                    className={`grid h-[22px] w-[22px] shrink-0 place-items-center rounded-full transition-colors ${
                      active
                        ? "bg-accent text-ink-inverse"
                        : "border-ink-3/60 border-[1.5px] bg-transparent"
                    }`}
                    aria-hidden
                  >
                    {active ? <Check size={13} strokeWidth={2.6} /> : null}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        <div>
          <div className="mb-1.5 px-0.5">
            <span className="text-ink-3 text-[12px] font-bold">{t("prefs.bias")}</span>
          </div>
          <div className="bg-surface border-line-1 divide-line-2 divide-y overflow-hidden rounded-[15px] border">
            {BIAS_OPTIONS.map(option => {
              const active = bias === option.value;
              return (
                <button
                  key={option.value}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => setBias(option.value)}
                  className="active:bg-press hover:bg-hover flex w-full items-center gap-3 px-3.5 py-2.5 text-left transition-colors"
                >
                  <span className="min-w-0 flex-1">
                    <span className="text-ink-1 block text-[14px] font-semibold">
                      {t(option.labelKey)}
                    </span>
                    <span className="text-ink-3 mt-0.5 block text-[11.5px]">
                      {t(option.descKey)}
                    </span>
                  </span>
                  <span
                    className={`grid h-[22px] w-[22px] shrink-0 place-items-center rounded-full transition-colors ${
                      active
                        ? "bg-accent text-ink-inverse"
                        : "border-ink-3/60 border-[1.5px] bg-transparent"
                    }`}
                    aria-hidden
                  >
                    {active ? <Check size={13} strokeWidth={2.6} /> : null}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        <button
          type="button"
          onClick={() => {
            onApply({ kinds, bias });
            onClose();
          }}
          className="bg-accent text-ink-inverse active:bg-accent-hover shadow-lift flex h-11 w-full items-center justify-center rounded-[14px] text-[14px] font-bold transition-colors"
        >
          {t("prefs.apply")}
        </button>
      </div>
    </BottomSheet>
  );
}

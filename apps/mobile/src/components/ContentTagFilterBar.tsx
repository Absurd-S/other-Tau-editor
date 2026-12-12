import { useMemo, useRef, useState } from "react";
import { SlidersHorizontal, X } from "lucide-react";
import type { TagCountItem } from "../types";
import { useEdgeFadeX } from "../hooks/useScrollState";
import { useContentTagFilterI18n } from "./ContentTagFilter.i18n";
import { buildTagTree, tagToneVars } from "./tagTone";
import ContentTagTreeSheet, { type TagFilterValue } from "./ContentTagTreeSheet";

export type { TagFilterValue };

type ContentTagFilterBarProps = {
  tags: readonly TagCountItem[];
  untaggedCount: number;
  totalCount?: number;
  value: TagFilterValue;
  onChange: (next: TagFilterValue) => void;
  className?: string;
};

const MAX_INLINE_ROOT_TAGS = 12;

export function ContentTagFilterBar({
  tags,
  untaggedCount,
  totalCount,
  value,
  onChange,
  className,
}: ContentTagFilterBarProps) {
  const { t, locale } = useContentTagFilterI18n();
  const [sheetOpen, setSheetOpen] = useState(false);
  const stripRef = useRef<HTMLDivElement | null>(null);
  useEdgeFadeX(stripRef);

  const rootTags = useMemo(() => buildTagTree(tags), [tags]);
  const inlineRoots = useMemo(() => rootTags.slice(0, MAX_INLINE_ROOT_TAGS), [rootTags]);

  if (tags.length === 0 && value.mode === "all") {
    return null;
  }

  const activeIsInlineRoot =
    value.mode === "tag" && inlineRoots.some(node => node.path === value.tag);
  const showActivePill = value.mode !== "all" && !activeIsInlineRoot;
  const activeTone = value.mode === "tag" ? tagToneVars(value.tag) : null;

  return (
    <>
      <div className={`flex items-center gap-2 ${className ?? ""}`}>
        <div
          ref={stripRef}
          className="edge-fade-x-scroll scrollbar-hide flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto py-0.5"
        >
          <button
            type="button"
            aria-pressed={value.mode === "all"}
            onClick={() => onChange({ mode: "all" })}
            className={`inline-flex shrink-0 items-center rounded-full px-3 py-[6px] text-[12.5px] transition-transform active:scale-95 ${
              value.mode === "all"
                ? "bg-accent-soft text-accent-text font-bold shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--tau-accent)_26%,transparent)]"
                : "bg-surface text-ink-2 font-semibold shadow-[inset_0_0_0_1px_var(--tau-line-1)]"
            }`}
          >
            {t("all")}
          </button>

          {showActivePill ? (
            <button
              type="button"
              aria-label={t("clear")}
              onClick={() => onChange({ mode: "all" })}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-full px-3 py-[6px] text-[12.5px] font-bold transition-transform active:scale-95"
              style={
                activeTone
                  ? {
                      background: activeTone.soft,
                      color: activeTone.color,
                      boxShadow: `inset 0 0 0 1.25px color-mix(in srgb, ${activeTone.color} 38%, transparent)`,
                    }
                  : {
                      background: "var(--tau-accent-soft)",
                      color: "var(--tau-accent-text)",
                      boxShadow:
                        "inset 0 0 0 1.25px color-mix(in srgb, var(--tau-accent) 32%, transparent)",
                    }
              }
            >
              {activeTone ? (
                <span
                  className="h-[6px] w-[6px] shrink-0 rounded-full"
                  style={{ background: activeTone.color }}
                  aria-hidden="true"
                />
              ) : null}
              <span className="max-w-[160px] truncate">
                {value.mode === "tag" ? value.tag : t("untagged")}
              </span>
              <X size={12} strokeWidth={2.6} className="shrink-0 opacity-75" aria-hidden="true" />
            </button>
          ) : null}

          {inlineRoots.map(node => {
            const tone = tagToneVars(node.path);
            const selected = value.mode === "tag" && value.tag === node.path;
            return (
              <button
                key={node.path}
                type="button"
                aria-pressed={selected}
                onClick={() =>
                  onChange(selected ? { mode: "all" } : { mode: "tag", tag: node.path })
                }
                className="inline-flex shrink-0 items-center gap-1.5 rounded-full px-3 py-[6px] text-[12.5px] transition-transform active:scale-95"
                style={
                  selected
                    ? {
                        background: tone.soft,
                        color: tone.color,
                        fontWeight: 700,
                        boxShadow: `inset 0 0 0 1.25px color-mix(in srgb, ${tone.color} 38%, transparent)`,
                      }
                    : {
                        background: `color-mix(in srgb, ${tone.soft} 44%, var(--tau-bg-surface))`,
                        color: "var(--tau-ink-1)",
                        fontWeight: 600,
                        boxShadow: `inset 0 0 0 1px color-mix(in srgb, ${tone.color} 16%, transparent)`,
                      }
                }
              >
                <span
                  className="h-[6px] w-[6px] shrink-0 rounded-full"
                  style={{ background: tone.color }}
                  aria-hidden="true"
                />
                <span>{node.name}</span>
                <span className="text-[11px] font-medium tabular-nums opacity-65">
                  {node.count.toLocaleString(locale)}
                </span>
              </button>
            );
          })}
        </div>

        <button
          type="button"
          onClick={() => setSheetOpen(true)}
          className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-3 py-[6px] text-[12.5px] font-semibold transition-transform active:scale-95 ${
            value.mode !== "all"
              ? "bg-accent-soft text-accent-text shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--tau-accent)_26%,transparent)]"
              : "bg-surface text-ink-2 shadow-[inset_0_0_0_1px_var(--tau-line-1)]"
          }`}
        >
          <SlidersHorizontal size={13} strokeWidth={2.2} aria-hidden="true" />
          <span>{t("drawer.trigger")}</span>
        </button>
      </div>

      <ContentTagTreeSheet
        open={sheetOpen}
        tags={tags}
        untaggedCount={untaggedCount}
        totalCount={totalCount}
        value={value}
        onSelect={onChange}
        onClose={() => setSheetOpen(false)}
      />
    </>
  );
}

export default ContentTagFilterBar;

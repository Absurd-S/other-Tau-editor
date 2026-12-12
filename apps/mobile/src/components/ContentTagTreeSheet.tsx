import { useEffect, useMemo, useState } from "react";
import type { TagCountItem } from "../types";
import BottomSheet from "./BottomSheet";
import { CheckBubble } from "./CheckBubble";
import { SearchField } from "./SearchField";
import { useContentTagFilterI18n } from "./ContentTagFilter.i18n";
import { buildTagTree, flattenTagTree, tagToneVars } from "./tagTone";

export type TagFilterValue = { mode: "all" } | { mode: "untagged" } | { mode: "tag"; tag: string };

type ContentTagTreeSheetProps = {
  open: boolean;
  tags: readonly TagCountItem[];
  untaggedCount: number;
  totalCount?: number;
  value: TagFilterValue;
  onSelect: (next: TagFilterValue) => void;
  onClose: () => void;
};

export function ContentTagTreeSheet({
  open,
  tags,
  untaggedCount,
  totalCount,
  value,
  onSelect,
  onClose,
}: ContentTagTreeSheetProps) {
  const { t, locale } = useContentTagFilterI18n();
  const [keyword, setKeyword] = useState("");

  useEffect(() => {
    if (!open) setKeyword("");
  }, [open]);

  const flatNodes = useMemo(() => flattenTagTree(buildTagTree(tags)), [tags]);
  const normalizedKeyword = keyword.trim().toLowerCase();

  const visibleNodes = useMemo(() => {
    if (!normalizedKeyword) return flatNodes;
    return flatNodes.filter(node => node.path.toLowerCase().includes(normalizedKeyword));
  }, [flatNodes, normalizedKeyword]);

  const showUntagged = !normalizedKeyword && (untaggedCount > 0 || value.mode === "untagged");

  const handlePick = (next: TagFilterValue) => {
    onSelect(next);
    onClose();
  };

  return (
    <BottomSheet open={open} title={t("drawer.title")} onClose={onClose}>
      <SearchField
        value={keyword}
        onValueChange={setKeyword}
        tone="surface"
        placeholder={t("drawer.searchPlaceholder")}
        className="border-line-1 mb-3 border"
      />

      <div className="max-h-[55vh] overflow-y-auto overscroll-contain">
        <div className="bg-surface [&>*+*]:border-line-1 overflow-hidden rounded-[14px] shadow-[inset_0_0_0_1px_var(--tau-line-1)] [&>*+*]:border-t">
          {!normalizedKeyword ? (
            <button
              type="button"
              onClick={() => handlePick({ mode: "all" })}
              className="active:bg-hover flex min-h-[46px] w-full items-center gap-2.5 px-3.5 py-2.5 text-left"
            >
              <span
                className="bg-accent h-[7px] w-[7px] shrink-0 rounded-full opacity-75"
                aria-hidden="true"
              />
              <span
                className={`min-w-0 flex-1 truncate text-[14.5px] ${
                  value.mode === "all" ? "text-ink-1 font-bold" : "text-ink-1 font-medium"
                }`}
              >
                {t("all")}
              </span>
              {typeof totalCount === "number" ? (
                <span className="text-ink-3 text-[12px] font-medium tabular-nums">
                  {totalCount.toLocaleString(locale)}
                </span>
              ) : null}
              {value.mode === "all" ? <CheckBubble /> : null}
            </button>
          ) : null}

          {visibleNodes.map(node => {
            const tone = tagToneVars(node.path);
            const selected = value.mode === "tag" && value.tag === node.path;
            const indentPx = normalizedKeyword ? 0 : node.depth * 18;
            return (
              <button
                key={node.path}
                type="button"
                onClick={() => handlePick({ mode: "tag", tag: node.path })}
                className="active:bg-hover flex min-h-[46px] w-full items-center gap-2.5 py-2.5 pr-3.5 text-left"
                style={{ paddingLeft: `${14 + indentPx}px` }}
              >
                {!normalizedKeyword && node.depth > 0 ? (
                  <span
                    className="bg-line-2 -ml-1 h-3 w-[1.5px] shrink-0 rounded-full"
                    aria-hidden="true"
                  />
                ) : null}
                <span
                  className="h-[7px] w-[7px] shrink-0 rounded-full"
                  style={{ background: tone.color }}
                  aria-hidden="true"
                />
                <span
                  className={`min-w-0 flex-1 truncate text-[14.5px] ${
                    selected ? "font-bold" : "text-ink-1 font-medium"
                  }`}
                  style={selected ? { color: tone.color } : undefined}
                >
                  {normalizedKeyword ? node.path : node.name}
                </span>
                <span className="text-ink-3 text-[12px] font-medium tabular-nums">
                  {node.count.toLocaleString(locale)}
                </span>
                {selected ? <CheckBubble /> : null}
              </button>
            );
          })}

          {showUntagged ? (
            <button
              type="button"
              onClick={() => handlePick({ mode: "untagged" })}
              className="active:bg-hover flex min-h-[46px] w-full items-center gap-2.5 px-3.5 py-2.5 text-left"
            >
              <span
                className="bg-ink-3 h-[7px] w-[7px] shrink-0 rounded-full opacity-45"
                aria-hidden="true"
              />
              <span
                className={`min-w-0 flex-1 truncate text-[14.5px] ${
                  value.mode === "untagged"
                    ? "text-accent-text font-bold"
                    : "text-ink-2 font-medium"
                }`}
              >
                {t("untagged")}
              </span>
              <span className="text-ink-3 text-[12px] font-medium tabular-nums">
                {untaggedCount.toLocaleString(locale)}
              </span>
              {value.mode === "untagged" ? <CheckBubble /> : null}
            </button>
          ) : null}

          {normalizedKeyword && visibleNodes.length === 0 ? (
            <div className="text-ink-3 px-4 py-8 text-center text-[13px]">
              {t("drawer.noMatch")}
            </div>
          ) : null}
        </div>
      </div>
    </BottomSheet>
  );
}

export default ContentTagTreeSheet;

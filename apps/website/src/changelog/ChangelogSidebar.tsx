import { useDeferredValue, useEffect, useMemo, useRef } from "react";
import { Search, Sparkles, X } from "lucide-react";
import { Checkbox, cn, FadeScroll } from "@tau/ui";
import {
  filterReleaseNotes,
  PLATFORMS,
  type ReleaseNote,
  type ReleasePlatform,
} from "./releases.ts";

interface ChangelogSidebarProps {
  platform: ReleasePlatform;
  notesByPlatform: Record<ReleasePlatform, readonly ReleaseNote[]>;
  selectedVersion: string | null;
  isOverview: boolean;
  filterQuery: string;
  onlyFeatures: boolean;
  onFilterQueryChange: (value: string) => void;
  onOnlyFeaturesChange: (value: boolean) => void;
  onSwitchPlatform: (platform: ReleasePlatform) => void;
  onSelectOverview: () => void;
  onSelectVersion: (version: string) => void;
  /** 仅当外部跳转（锚点 / ⌘K / 上下翻页）改变目标版本时，将对应条目滚入左侧可视区 */
  scrollSyncToken: number;
}

export function ChangelogSidebar({
  platform,
  notesByPlatform,
  selectedVersion,
  isOverview,
  filterQuery,
  onlyFeatures,
  onFilterQueryChange,
  onOnlyFeaturesChange,
  onSwitchPlatform,
  onSelectOverview,
  onSelectVersion,
  scrollSyncToken,
}: ChangelogSidebarProps) {
  const notes = notesByPlatform[platform];
  const latestVersion = notes[0]?.version;
  const deferredQuery = useDeferredValue(filterQuery);
  const filtered = useMemo(
    () => filterReleaseNotes(notes, deferredQuery, onlyFeatures),
    [notes, deferredQuery, onlyFeatures]
  );

  const listScrollRef = useRef<HTMLDivElement>(null);
  const activeItemRef = useRef<HTMLButtonElement>(null);
  const isFiltering = Boolean(deferredQuery.trim()) || onlyFeatures;

  useEffect(() => {
    if (!scrollSyncToken) return;
    activeItemRef.current?.scrollIntoView({ block: "nearest" });
  }, [scrollSyncToken, platform, selectedVersion, isOverview]);

  // 切端时左侧列表回到顶部
  useEffect(() => {
    listScrollRef.current?.scrollTo({ top: 0 });
  }, [platform]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* 顶部控件固定，不随下方版本列表滚走 */}
      <div className="shrink-0 space-y-3 pb-3">
        <div
          role="tablist"
          aria-label="选择平台"
          className="bg-hover grid grid-cols-2 gap-1 rounded-[10px] p-1"
        >
          {PLATFORMS.map(item => {
            const selected = item.key === platform;
            return (
              <button
                key={item.key}
                type="button"
                role="tab"
                aria-selected={selected}
                onClick={() => onSwitchPlatform(item.key)}
                className={cn(
                  "inline-flex h-8 items-center justify-center gap-1.5 rounded-[8px] px-2.5 text-[13px] transition-colors",
                  selected
                    ? "bg-surface text-ink-1 shadow-card font-medium"
                    : "text-ink-2 hover:text-ink-1"
                )}
              >
                <span>{item.label}</span>
                <span className="bg-hover text-ink-3 rounded-full px-1.5 text-[11.5px] tabular-nums">
                  {notesByPlatform[item.key].length}
                </span>
              </button>
            );
          })}
        </div>

        <div className="border-line-1 bg-surface focus-within:border-accent flex h-9 items-center gap-2 rounded-[10px] border px-2.5 transition-colors">
          <Search className="text-ink-3 size-3.5 shrink-0" />
          <input
            type="search"
            aria-label="筛选版本或特性"
            value={filterQuery}
            onChange={event => onFilterQueryChange(event.target.value)}
            placeholder="筛选版本或特性…"
            className="text-ink-1 placeholder:text-ink-3 min-w-0 flex-1 bg-transparent text-[13px] outline-none"
          />
          {filterQuery && (
            <button
              type="button"
              onClick={() => onFilterQueryChange("")}
              aria-label="清除筛选"
              className="text-ink-3 hover:text-ink-1 grid size-5 shrink-0 place-items-center rounded-[5px]"
            >
              <X className="size-3.5" />
            </button>
          )}
        </div>

        <div className="flex items-center justify-between gap-2 px-0.5 text-[12.5px]">
          <Checkbox
            checked={onlyFeatures}
            onChange={event => onOnlyFeaturesChange(event.target.checked)}
            label={<span className="text-ink-2 text-[12.5px]">只看含新功能的版本</span>}
          />
          {isFiltering && (
            <span className="text-ink-3 shrink-0 tabular-nums">{filtered.length} 版</span>
          )}
        </div>
      </div>

      {/* 下方独立滚动列表：直接按版本从新到旧排列，不人为分系列 */}
      <FadeScroll
        scrollRef={listScrollRef}
        topFade={false}
        className="border-line-1 min-h-0 flex-1 border-t pt-2.5 pb-6"
      >
        <nav aria-label="版本目录" className="pr-1">
          {!deferredQuery.trim() && (
            <div className="border-line-2 mb-2.5 border-b pb-2.5">
              <button
                ref={isOverview ? activeItemRef : undefined}
                type="button"
                onClick={onSelectOverview}
                aria-current={isOverview ? "page" : undefined}
                className={cn(
                  "flex w-full items-center justify-between gap-2 rounded-[9px] px-3 py-2 text-left text-[13.5px] transition-colors",
                  isOverview
                    ? "bg-selected text-accent-text font-medium"
                    : "text-ink-1 hover:bg-hover"
                )}
              >
                <span className="flex items-center gap-2">
                  <Sparkles className="size-3.5 shrink-0 opacity-80" />
                  <span>近期更新亮点总览</span>
                </span>
                <span className="text-ink-3 text-[12px]">近 6 版</span>
              </button>
            </div>
          )}

          {filtered.length > 0 ? (
            <ul className="space-y-0.5">
              {filtered.map(note => {
                const active = !isOverview && selectedVersion === note.version;
                const isLatest = note.version === latestVersion;
                const subtitle = note.highlights[0] ?? "";
                return (
                  <li key={note.version}>
                    <button
                      ref={active ? activeItemRef : undefined}
                      type="button"
                      onClick={() => onSelectVersion(note.version)}
                      aria-current={active ? "page" : undefined}
                      className={cn(
                        "block w-full rounded-[9px] px-3 py-2 text-left transition-colors",
                        active ? "bg-selected" : "hover:bg-hover"
                      )}
                    >
                      <span className="flex items-center gap-2">
                        <span
                          className={cn(
                            "font-tau-mono text-[13px] tabular-nums",
                            active
                              ? "text-accent-text font-semibold"
                              : note.hasFeatures
                                ? "text-ink-1 font-semibold"
                                : "text-ink-2 font-normal"
                          )}
                        >
                          v{note.version}
                        </span>
                        {isLatest && (
                          <span className="bg-accent-soft text-accent-text rounded-full px-1.5 py-0 text-[11px] font-medium">
                            最新
                          </span>
                        )}
                        {!note.hasFeatures && (
                          <span className="text-ink-3 text-[11.5px]">维护</span>
                        )}
                      </span>
                      {subtitle && (
                        <span className="text-ink-3 mt-0.5 block truncate text-[12px] leading-snug">
                          {subtitle}
                        </span>
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : (
            <div className="px-3 py-8 text-center text-[13px]">
              <p className="text-ink-3">没有匹配的版本</p>
              <button
                type="button"
                onClick={() => {
                  onFilterQueryChange("");
                  onOnlyFeaturesChange(false);
                }}
                className="text-accent-text mt-2 text-[12.5px] font-medium hover:underline"
              >
                清除筛选条件
              </button>
            </div>
          )}
        </nav>
      </FadeScroll>
    </div>
  );
}

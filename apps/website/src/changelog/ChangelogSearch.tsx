import { useDeferredValue, useEffect, useId, useMemo, useRef, useState } from "react";
import { ArrowUpRight, Search, X } from "lucide-react";
import { Dialog, FadeScroll } from "@tau/ui";
import {
  PLATFORMS,
  searchAllReleases,
  type ReleaseNote,
  type ReleasePlatform,
  type ReleaseSearchHit,
} from "./releases.ts";

function HighlightRange({ text, range }: { text: string; range?: readonly [number, number] }) {
  if (!range) return text;
  const [start, end] = range;
  return (
    <>
      {text.slice(0, start)}
      <mark className="bg-accent-soft text-accent-text rounded-sm">{text.slice(start, end)}</mark>
      {text.slice(end)}
    </>
  );
}

interface ChangelogSearchProps {
  notesByPlatform: Record<ReleasePlatform, readonly ReleaseNote[]>;
  onSelect: (platform: ReleasePlatform, version: string) => void;
  onOpen: () => void;
}

const platformLabels = Object.fromEntries(PLATFORMS.map(item => [item.key, item.label])) as Record<
  ReleasePlatform,
  string
>;

export function ChangelogSearch({ notesByPlatform, onSelect, onOpen }: ChangelogSearchProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query);
  const [activeIndex, setActiveIndex] = useState(0);
  const resultsId = useId();
  const resultsRef = useRef<HTMLUListElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const hits = useMemo(
    () => searchAllReleases(notesByPlatform, deferredQuery),
    [notesByPlatform, deferredQuery]
  );

  const recentFallback = useMemo<ReleaseSearchHit[]>(
    () => [
      ...notesByPlatform.desktop.slice(0, 4).map(note => ({
        platform: "desktop" as const,
        note,
        excerpt: note.highlights.slice(0, 2).join(" · "),
      })),
      ...notesByPlatform.mobile.slice(0, 2).map(note => ({
        platform: "mobile" as const,
        note,
        excerpt: note.highlights.slice(0, 2).join(" · "),
      })),
    ],
    [notesByPlatform]
  );

  const hasQuery = Boolean(deferredQuery.trim());
  const displayList = hasQuery ? hits : recentFallback;
  const active = Math.min(activeIndex, Math.max(0, displayList.length - 1));

  const openSearch = () => {
    onOpen();
    setOpen(true);
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.isComposing ||
        event.altKey ||
        event.shiftKey ||
        event.key.toLowerCase() !== "k" ||
        !(event.metaKey || event.ctrlKey) ||
        (event.target instanceof Element &&
          event.target.closest(
            "input, textarea, select, [contenteditable]:not([contenteditable=false])"
          ))
      )
        return;
      event.preventDefault();
      triggerRef.current?.click();
    };
    addEventListener("keydown", onKeyDown);
    return () => removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    if (open) resultsRef.current?.children[active]?.scrollIntoView?.({ block: "nearest" });
  }, [open, active, displayList]);

  const pick = (platform: ReleasePlatform, version: string) => {
    setOpen(false);
    setQuery("");
    onSelect(platform, version);
  };

  const totalCount = notesByPlatform.desktop.length + notesByPlatform.mobile.length;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-label="搜索更新日志"
        aria-haspopup="dialog"
        onClick={openSearch}
        className="text-ink-2 border-line-1 hover:bg-hover hover:text-ink-1 inline-flex h-9 items-center gap-2 rounded-[10px] border px-3 text-[13px] transition-colors"
      >
        <Search className="size-4" />
        <span className="max-md:hidden">搜索更新日志</span>
        <kbd className="text-ink-3 text-[11px] max-lg:hidden">⌘ / Ctrl K</kbd>
      </button>
      <Dialog
        open={open}
        onOpenChange={setOpen}
        title="搜索更新日志"
        width={640}
        header={
          <div className="border-line-1 flex items-center gap-3 border-b px-4 py-3">
            <Search className="text-ink-3 size-5 shrink-0" />
            <input
              data-autofocus
              type="search"
              role="combobox"
              aria-label="搜索更新日志"
              aria-autocomplete="list"
              aria-controls={resultsId}
              aria-expanded={Boolean(displayList.length)}
              aria-activedescendant={displayList.length ? `${resultsId}-${active}` : undefined}
              value={query}
              onChange={event => {
                setQuery(event.target.value);
                setActiveIndex(0);
              }}
              onKeyDown={event => {
                if (event.nativeEvent.isComposing) return;
                if ((event.key === "ArrowDown" || event.key === "ArrowUp") && displayList.length) {
                  event.preventDefault();
                  setActiveIndex(
                    (active + (event.key === "ArrowDown" ? 1 : displayList.length - 1)) %
                      displayList.length
                  );
                } else if (
                  event.key === "Enter" &&
                  displayList[active] &&
                  query === deferredQuery
                ) {
                  event.preventDefault();
                  pick(displayList[active].platform, displayList[active].note.version);
                }
              }}
              placeholder="搜索功能、关键词或版本号（如 电子书、白板、0.74）…"
              className="text-ink-1 placeholder:text-ink-3 min-w-0 flex-1 bg-transparent py-1 text-[16px] outline-none"
            />
            {query && (
              <button
                type="button"
                onClick={() => {
                  setQuery("");
                  setActiveIndex(0);
                }}
                aria-label="清空搜索词"
                className="text-ink-3 hover:text-ink-1 px-1.5 text-[12px]"
              >
                清空
              </button>
            )}
            <button
              type="button"
              onClick={() => setOpen(false)}
              aria-label="关闭搜索"
              className="text-ink-3 hover:text-ink-1 grid size-8 shrink-0 place-items-center rounded-[8px]"
            >
              <X className="size-4" />
            </button>
          </div>
        }
      >
        <FadeScroll className="min-h-0 p-2">
          <p role="status" className="text-ink-3 px-3 py-2 text-[13px]">
            {!hasQuery
              ? `最近发布（共收录 ${totalCount} 个版本）`
              : hits.length
                ? `找到 ${hits.length} 个相关版本`
                : "没有找到相关更新记录，试试其他关键词或版本号。"}
          </p>
          <ul id={resultsId} ref={resultsRef} role="listbox" aria-label="搜索结果">
            {displayList.map((hit, index) => (
              <li
                key={`${hit.platform}-${hit.note.version}`}
                id={`${resultsId}-${index}`}
                role="option"
                aria-selected={index === active}
              >
                <button
                  type="button"
                  tabIndex={-1}
                  onMouseEnter={() => setActiveIndex(index)}
                  onClick={() => pick(hit.platform, hit.note.version)}
                  className={`flex w-full items-center gap-4 rounded-[10px] px-3 py-2.5 text-left transition-colors ${index === active ? "bg-hover" : "hover:bg-hover"}`}
                >
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-2">
                      <span className="bg-hover text-ink-2 rounded-[5px] px-1.5 py-0.5 text-[11.5px]">
                        {platformLabels[hit.platform]}
                      </span>
                      <span className="text-ink-1 font-tau-mono text-[14px] font-semibold tabular-nums">
                        v<HighlightRange text={hit.note.version} range={hit.versionRange} />
                      </span>
                      {!hit.note.hasFeatures && (
                        <span className="text-ink-3 text-[12px]">维护更新</span>
                      )}
                    </span>
                    {hit.excerpt && (
                      <span className="text-ink-2 mt-1 block truncate text-[13px] leading-relaxed">
                        <HighlightRange text={hit.excerpt} range={hit.matchRange} />
                      </span>
                    )}
                  </span>
                  <ArrowUpRight className="text-ink-3 size-4 shrink-0" />
                </button>
              </li>
            ))}
          </ul>
        </FadeScroll>
        <p className="text-ink-3 border-line-1 border-t px-5 py-3 text-[12px]">
          ↑ ↓ 选择 · Enter 打开 · Esc 关闭
        </p>
      </Dialog>
    </>
  );
}

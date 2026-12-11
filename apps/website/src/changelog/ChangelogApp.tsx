import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Link2,
  X,
} from "lucide-react";
import { DndProvider } from "react-dnd";
import { HTML5Backend } from "react-dnd-html5-backend";
import { Editor } from "@tau/editor";
import { cn, FadeScroll, lockBodyScroll } from "@tau/ui";
import { DocsHeader } from "../docs/DocsHeader.tsx";
import { getDocsKit } from "../docs/editorKit.ts";
import { docsMarkdown } from "../docs/editorMarkdown.ts";
import { ChangelogSearch } from "./ChangelogSearch.tsx";
import { ChangelogSidebar } from "./ChangelogSidebar.tsx";
import {
  collectReleaseNotes,
  overviewAnchor,
  parseReleaseHash,
  PLATFORMS,
  releaseAnchor,
  type ReleaseNote,
  type ReleasePlatform,
  type ReleaseSectionKind,
} from "./releases.ts";

const NOTES: Record<ReleasePlatform, ReleaseNote[]> = {
  desktop: collectReleaseNotes(
    import.meta.glob<string>("../../../desktop/release-notes/*.md", {
      query: "?raw",
      import: "default",
      eager: true,
    })
  ),
  mobile: collectReleaseNotes(
    import.meta.glob<string>("../../../mobile/release-notes/*.md", {
      query: "?raw",
      import: "default",
      eager: true,
    })
  ),
};

const OVERVIEW_LIMIT = 6;

function subscribeHash(listener: () => void) {
  addEventListener("hashchange", listener);
  return () => removeEventListener("hashchange", listener);
}

const useHash = () => useSyncExternalStore(subscribeHash, () => location.hash);

function setHash(hash: string) {
  if (location.hash === hash) return;
  history.pushState(null, "", hash || location.pathname);
  dispatchEvent(new HashChangeEvent("hashchange"));
}

const ReleaseBody = memo(function ReleaseBody({ markdown }: { markdown: string }) {
  const value = useMemo(() => docsMarkdown.importFromMarkdown(markdown), [markdown]);
  return <Editor kit={getDocsKit()} initValue={value} readonly />;
});

function sectionBadgeClass(kind: ReleaseSectionKind): string {
  switch (kind) {
    case "feat":
      return "bg-ok-soft text-ok";
    case "imp":
      return "bg-info-soft text-info";
    case "plugin":
      return "bg-tag-3-soft text-tag-3";
    case "notice":
      return "bg-warn-soft text-warn";
    default:
      return "bg-hover text-ink-2";
  }
}

function VersionNavCard({
  note,
  direction,
  onSelect,
}: {
  note: ReleaseNote;
  direction: "newer" | "older";
  onSelect: (version: string) => void;
}) {
  const Icon = direction === "newer" ? ArrowLeft : ArrowRight;
  const preview = note.highlights[0];
  return (
    <button
      type="button"
      onClick={() => onSelect(note.version)}
      className={cn(
        "border-line-1 bg-surface hover:border-accent group flex min-w-0 flex-1 flex-col gap-1 rounded-[12px] border px-4 py-3 text-left transition-colors",
        direction === "older" && "items-end text-right"
      )}
    >
      <span className="text-ink-3 text-[12px]">
        {direction === "newer" ? "更新的版本" : "更早的版本"}
      </span>
      <span className="text-ink-1 group-hover:text-accent-text font-tau-mono flex items-center gap-1.5 text-[15px] font-medium tabular-nums">
        {direction === "newer" && <Icon className="size-4 shrink-0" />}v{note.version}
        {direction === "older" && <Icon className="size-4 shrink-0" />}
      </span>
      {preview && <span className="text-ink-2 w-full truncate text-[12.5px]">{preview}</span>}
    </button>
  );
}

function RecentOverview({
  platformLabel,
  notes,
  onSelectVersion,
}: {
  platformLabel: string;
  notes: readonly ReleaseNote[];
  onSelectVersion: (version: string) => void;
}) {
  const latestVersion = notes[0]?.version;
  const featured = useMemo(
    () => notes.filter(note => note.hasFeatures).slice(0, OVERVIEW_LIMIT),
    [notes]
  );

  return (
    <div>
      <p className="text-accent-text text-[13px] font-medium">更新日志 · {platformLabel}</p>
      <h1 className="mt-2 font-serif text-[32px] leading-tight font-semibold max-sm:text-[26px]">
        近期更新亮点
      </h1>
      <p className="text-ink-2 mt-2.5 text-[15px] leading-relaxed">
        汇总最近 {featured.length} 个功能版本的核心变化，点任意版本号进入完整说明。
      </p>

      <div className="bg-surface shadow-card divide-line-1 mt-6 divide-y rounded-[16px] px-5 py-2 sm:mt-7 sm:px-8">
        {featured.map(note => {
          const items = (
            note.featureHighlights.length ? note.featureHighlights : note.highlights
          ).slice(0, 6);
          return (
            <section key={note.version} className="py-6">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2.5">
                  <button
                    type="button"
                    onClick={() => onSelectVersion(note.version)}
                    className="hover:text-accent-text font-serif text-[23px] font-semibold tabular-nums transition-colors"
                  >
                    v{note.version}
                  </button>
                  {note.version === latestVersion && (
                    <span className="bg-accent-soft text-accent-text rounded-full px-2 py-0.5 text-[12px] font-medium">
                      最新
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => onSelectVersion(note.version)}
                  className="text-accent-text inline-flex items-center gap-1 text-[13px] font-medium hover:underline"
                >
                  阅读完整说明
                  <ArrowRight className="size-3.5" />
                </button>
              </div>
              <ul className="text-ink-2 mt-3.5 grid grid-cols-1 gap-x-6 gap-y-2 text-[14px] leading-relaxed sm:grid-cols-2">
                {items.map(item => (
                  <li key={item} className="flex items-start gap-2">
                    <span className="bg-accent-text/70 mt-[9px] size-1.5 shrink-0 rounded-full" />
                    <span>{item}</span>
                  </li>
                ))}
              </ul>
            </section>
          );
        })}
      </div>
    </div>
  );
}

export function ChangelogApp() {
  const { platform, version: targetVersion, overview } = parseReleaseHash(useHash());
  const notes = NOTES[platform];
  const currentPlatform = PLATFORMS.find(item => item.key === platform) ?? PLATFORMS[0];
  const isOverview = Boolean(overview);

  const selectedNote = useMemo(() => {
    if (isOverview) return null;
    if (targetVersion) {
      const found = notes.find(note => note.version === targetVersion);
      if (found) return found;
    }
    return notes[0] ?? null;
  }, [isOverview, notes, targetVersion]);

  const currentIndex = selectedNote ? notes.indexOf(selectedNote) : -1;
  const newerNote = currentIndex > 0 ? notes[currentIndex - 1] : null;
  const olderNote =
    currentIndex >= 0 && currentIndex < notes.length - 1 ? notes[currentIndex + 1] : null;

  const [navOpen, setNavOpen] = useState(false);
  const [filterQuery, setFilterQuery] = useState("");
  const [onlyFeatures, setOnlyFeatures] = useState(false);
  const [copied, setCopied] = useState(false);
  const [scrollSyncToken, setScrollSyncToken] = useState(1);

  const detailScrollRef = useRef<HTMLDivElement>(null);
  const articleRef = useRef<HTMLElement>(null);

  const closeNav = useCallback(() => setNavOpen(false), []);

  // 页面标题随当前端与版本更新
  useEffect(() => {
    if (isOverview) {
      document.title = `近期亮点 · ${currentPlatform.label}更新日志 · Tau`;
    } else if (selectedNote) {
      document.title = `v${selectedNote.version} · ${currentPlatform.label}更新日志 · Tau`;
    } else {
      document.title = "更新日志 · Tau";
    }
  }, [isOverview, selectedNote, currentPlatform.label]);

  // 切换版本或视图时，仅重置右侧阅读区滚动位置，保持左侧目录滚动位置不变
  useEffect(() => {
    detailScrollRef.current?.scrollTo({ top: 0 });
    window.scrollTo({ top: 0 });
    setCopied(false);
  }, [platform, selectedNote?.version, isOverview]);

  // 移动端抽屉打开时锁定页面背景滚动并监听 Esc
  useEffect(() => {
    if (!navOpen) return;
    const unlock = lockBodyScroll(document);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeNav();
    };
    addEventListener("keydown", onKeyDown);
    return () => {
      unlock();
      removeEventListener("keydown", onKeyDown);
    };
  }, [navOpen, closeNav]);

  const switchPlatform = useCallback((nextPlatform: ReleasePlatform) => {
    setFilterQuery("");
    setHash(`#${nextPlatform}`);
    setScrollSyncToken(token => token + 1);
  }, []);

  const selectVersion = useCallback(
    (version: string, syncList = false) => {
      setHash(`#${releaseAnchor(platform, version)}`);
      setNavOpen(false);
      if (syncList) setScrollSyncToken(token => token + 1);
    },
    [platform]
  );

  const selectOverview = useCallback(() => {
    setHash(`#${overviewAnchor(platform)}`);
    setNavOpen(false);
  }, [platform]);

  const selectFromSearch = useCallback((targetPlatform: ReleasePlatform, version: string) => {
    setFilterQuery("");
    setOnlyFeatures(false);
    setHash(`#${releaseAnchor(targetPlatform, version)}`);
    setNavOpen(false);
    setScrollSyncToken(token => token + 1);
  }, []);

  const jumpToSection = useCallback((title: string) => {
    const container = articleRef.current;
    if (!container) return;
    const heading = Array.from(container.querySelectorAll<HTMLElement>("h2, h3, h4")).find(
      el => el.textContent?.trim() === title
    );
    if (!heading) return;

    const scroller = detailScrollRef.current;
    if (scroller && scroller.scrollHeight > scroller.clientHeight + 4) {
      const top =
        heading.getBoundingClientRect().top -
        scroller.getBoundingClientRect().top +
        scroller.scrollTop -
        24;
      scroller.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
    } else {
      const top = heading.getBoundingClientRect().top + window.scrollY - 124;
      window.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
    }
  }, []);

  const copyVersionLink = useCallback(() => {
    if (!selectedNote) return;
    const url = `${location.origin}${location.pathname}#${releaseAnchor(platform, selectedNote.version)}`;
    navigator.clipboard?.writeText(url).then(
      () => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1600);
      },
      () => {}
    );
  }, [platform, selectedNote]);

  const sidebarProps = {
    platform,
    notesByPlatform: NOTES,
    selectedVersion: selectedNote?.version ?? null,
    isOverview,
    filterQuery,
    onlyFeatures,
    onFilterQueryChange: setFilterQuery,
    onOnlyFeaturesChange: setOnlyFeatures,
    onSwitchPlatform: switchPlatform,
    onSelectOverview: selectOverview,
    onSelectVersion: (version: string) => selectVersion(version, false),
    scrollSyncToken,
  };

  return (
    <DndProvider backend={HTML5Backend}>
      <div className="bg-page font-tau text-ink-1 min-h-dvh lg:flex lg:h-dvh lg:flex-col lg:overflow-hidden">
        {/* 顶栏与移动端版本条作为单一实底吸顶块，消除错位、透字与滚动渐隐层串扰 */}
        <div className="bg-page sticky top-0 z-50 shrink-0">
          <DocsHeader
            current="changelog"
            search={
              <ChangelogSearch
                notesByPlatform={NOTES}
                onSelect={selectFromSearch}
                onOpen={closeNav}
              />
            }
          />

          {/* 移动端版本切换条：单手快速呼出版本列表或翻阅前后版本 */}
          <div className="border-line-1 bg-page border-b lg:hidden">
            <div className="flex h-12 items-center gap-2 px-4">
              <button
                type="button"
                onClick={() => setNavOpen(open => !open)}
                aria-expanded={navOpen}
                aria-label={navOpen ? "收起版本列表" : "展开版本列表"}
                className="hover:bg-hover flex min-w-0 flex-1 items-center gap-2 rounded-[8px] px-2 py-1.5 text-left transition-colors"
              >
                <span className="bg-hover text-ink-2 shrink-0 rounded-[5px] px-1.5 py-0.5 text-[11.5px]">
                  {currentPlatform.label}
                </span>
                <span className="text-ink-1 font-tau-mono truncate text-[14px] font-semibold tabular-nums">
                  {isOverview
                    ? "近期更新亮点"
                    : selectedNote
                      ? `v${selectedNote.version}`
                      : "更新日志"}
                </span>
                {!isOverview && selectedNote?.version === notes[0]?.version && (
                  <span className="bg-accent-soft text-accent-text shrink-0 rounded-full px-1.5 py-0 text-[11px] font-medium">
                    最新
                  </span>
                )}
                {navOpen ? (
                  <X className="text-ink-2 ml-auto size-4 shrink-0" />
                ) : (
                  <ChevronDown className="text-ink-3 ml-auto size-4 shrink-0" />
                )}
              </button>

              {!isOverview && !navOpen && (
                <div className="border-line-1 flex shrink-0 items-center gap-0.5 border-l pl-2">
                  <button
                    type="button"
                    disabled={!newerNote}
                    onClick={() => newerNote && selectVersion(newerNote.version, true)}
                    aria-label={newerNote ? `查看更新的版本 v${newerNote.version}` : "已是最新版本"}
                    className="text-ink-2 hover:bg-hover hover:text-ink-1 disabled:text-ink-3/40 grid size-8 place-items-center rounded-[8px] transition-colors disabled:pointer-events-none"
                  >
                    <ChevronLeft className="size-4" />
                  </button>
                  <button
                    type="button"
                    disabled={!olderNote}
                    onClick={() => olderNote && selectVersion(olderNote.version, true)}
                    aria-label={olderNote ? `查看更早的版本 v${olderNote.version}` : "已是最早版本"}
                    className="text-ink-2 hover:bg-hover hover:text-ink-1 disabled:text-ink-3/40 grid size-8 place-items-center rounded-[8px] transition-colors disabled:pointer-events-none"
                  >
                    <ChevronRight className="size-4" />
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* 移动端版本目录抽屉（紧接在 61px 顶栏 + 49px 版本条下方） */}
        {navOpen && (
          <div
            role="dialog"
            aria-modal="true"
            aria-label="版本目录"
            className="bg-page fixed inset-x-0 top-[109px] bottom-0 z-[45] px-4 pt-4 pb-2 lg:hidden"
          >
            <ChangelogSidebar {...sidebarProps} />
          </div>
        )}

        {/* 主体双栏：桌面端左右各自独立滚动；移动端自然整页滚动 */}
        <div className="mx-auto flex w-full max-w-[1360px] flex-1 lg:min-h-0 lg:gap-10 lg:px-6">
          <aside className="hidden w-[304px] shrink-0 lg:flex lg:min-h-0 lg:flex-col lg:pt-6">
            <ChangelogSidebar {...sidebarProps} />
          </aside>

          <FadeScroll
            scrollRef={detailScrollRef}
            className="min-w-0 flex-1 max-lg:overflow-visible max-lg:border-r-0 lg:h-full"
          >
            <main className="mx-auto max-w-[780px] px-4 py-6 sm:px-6 lg:px-2 lg:py-8">
              {isOverview ? (
                <RecentOverview
                  platformLabel={currentPlatform.label}
                  notes={notes}
                  onSelectVersion={version => selectVersion(version, true)}
                />
              ) : selectedNote ? (
                <>
                  <article
                    ref={articleRef}
                    className="bg-surface shadow-card rounded-[16px] px-5 py-6 sm:px-9 sm:py-9"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="text-ink-3 text-[13px]">
                        <span className="text-accent-text font-medium">
                          {currentPlatform.label}
                        </span>
                        <span className="mx-2 opacity-50">·</span>
                        <span>{currentPlatform.summary}</span>
                      </p>
                      <button
                        type="button"
                        onClick={copyVersionLink}
                        aria-label="复制本版本链接"
                        className="text-ink-3 hover:bg-hover hover:text-ink-1 inline-flex h-7 items-center gap-1.5 rounded-[7px] px-2 text-[12px] transition-colors"
                      >
                        {copied ? (
                          <>
                            <Check className="text-ok size-3.5" />
                            <span className="text-ok">已复制链接</span>
                          </>
                        ) : (
                          <>
                            <Link2 className="size-3.5" />
                            <span>复制链接</span>
                          </>
                        )}
                      </button>
                    </div>

                    <div className="mt-2.5 flex flex-wrap items-center gap-3">
                      <h1 className="font-serif text-[34px] leading-none font-semibold tabular-nums max-sm:text-[28px]">
                        v{selectedNote.version}
                      </h1>
                      {selectedNote.version === notes[0]?.version && (
                        <span className="bg-accent-soft text-accent-text rounded-full px-2.5 py-0.5 text-[12px] font-medium">
                          最新
                        </span>
                      )}
                      {!selectedNote.hasFeatures && (
                        <span className="bg-hover text-ink-2 rounded-full px-2.5 py-0.5 text-[12px]">
                          维护更新
                        </span>
                      )}
                    </div>

                    {selectedNote.sections.length > 0 && (
                      <div className="border-line-1 mt-4 flex flex-wrap gap-2 border-b pb-6">
                        {selectedNote.sections.map(section => (
                          <button
                            key={section.title}
                            type="button"
                            onClick={() => jumpToSection(section.title)}
                            className={cn(
                              "inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[12.5px] font-medium transition-opacity hover:opacity-85",
                              sectionBadgeClass(section.kind)
                            )}
                          >
                            <span>{section.title}</span>
                            {section.count > 0 && (
                              <span className="tabular-nums opacity-75">{section.count}</span>
                            )}
                          </button>
                        ))}
                      </div>
                    )}

                    <div
                      className={
                        selectedNote.sections.length > 0
                          ? "mt-6"
                          : "border-line-1 mt-5 border-t pt-6"
                      }
                    >
                      <ReleaseBody
                        key={`${platform}-${selectedNote.version}`}
                        markdown={selectedNote.markdown}
                      />
                    </div>
                  </article>

                  {(newerNote || olderNote) && (
                    <div className="mt-5 flex gap-3 max-sm:flex-col">
                      {newerNote ? (
                        <VersionNavCard
                          note={newerNote}
                          direction="newer"
                          onSelect={version => selectVersion(version, true)}
                        />
                      ) : (
                        <span className="flex-1 max-sm:hidden" />
                      )}
                      {olderNote ? (
                        <VersionNavCard
                          note={olderNote}
                          direction="older"
                          onSelect={version => selectVersion(version, true)}
                        />
                      ) : (
                        <span className="flex-1 max-sm:hidden" />
                      )}
                    </div>
                  )}

                  <p className="text-ink-3 mt-8 pb-4 text-center text-[12.5px]">
                    {currentPlatform.label}共发布 {notes.length} 个版本 ·
                    应用内可在「关于与更新」查看本版内容
                  </p>
                </>
              ) : null}
            </main>
          </FadeScroll>
        </div>
      </div>
    </DndProvider>
  );
}

/**
 * 公开分享页（侧栏「分享」组）：当前资料库已授权空间的全部分享（服务端事实，本机只缓存）、
 * 用量、设备关联与空间合并。本机找不到原文的分享仍可打开、复制和取消，但不能更新。
 * 外壳为一整张纸：列表直落纸面（不套内层阴影盒），顶部细描边概览条收拢空间与设备，
 * 点选行在纸右缘展开非模态「页边注」检视面板。
 */
import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ArrowDownUp,
  Check,
  ChevronDown,
  ChevronRight,
  CloudOff,
  CloudUpload,
  Copy,
  Database,
  Earth,
  ExternalLink,
  FileQuestion,
  FileText,
  Filter as FilterIcon,
  FolderKanban,
  HardDrive,
  History,
  Info,
  KeyRound,
  Laptop,
  Layers,
  Link2Off,
  MoreHorizontal,
  RefreshCw,
  Search,
  ShieldOff,
  Sparkles,
  WifiOff,
  type LucideIcon,
} from "lucide-react";
import {
  Button,
  ConfirmDialog,
  FadeScroll,
  FilterPill,
  IconButton,
  Input,
  Menu,
  Spinner,
  cn,
  toast,
} from "@tau/ui";
import { openExternal } from "@/commands/extra";
import { getProjectItemById } from "@/commands/project";
import { SortHeader } from "@/features/shared/list/ListControls";
import { openPage } from "@/services/page-navigation";
import type {
  PendingPairing,
  PublicShareOverview,
  PublicShareRow,
  ShareContentType,
  SpaceDevice,
  SpaceUsage,
} from "@/types/public-share";
import { displayShareUrl, formatShareBytes, formatShareDate, formatShareTime } from "../format";
import { usePublicShareI18n, type PublicShareT } from "../i18n";
import { TYPE_LABEL_KEY, getShareRowState } from "../model";
import {
  useCancelPublicShare,
  useInvalidatePublicShare,
  usePublicShareCommands,
  usePublicShareDevices,
  usePublicShareOverview,
  usePublicSharePendingPairings,
} from "../queries";
import { CancelImpact } from "./PublicShareDialog";
import { usePublicShareDialog } from "./PublicShareEntry";
import { PairingDialog } from "./PairingDialog";
import { ShareInspectorPane } from "./ShareInspectorPane";
import { DevicesDialog, MergeDialog, UsageDetailDialog } from "./SpaceDialogs";
import {
  ContentTypeIcon,
  NoticeStrip,
  ShareIcon,
  StatusPill,
  UsageTrack,
  copyShareUrl,
} from "./parts";

type StatusFilter = "all" | "public" | "modified" | "disabled" | "cancelled";
type TypeFilter = "all" | ShareContentType;
type SortKey = "published" | "bytes" | "title";

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

function openOriginal(row: PublicShareRow) {
  const local = row.local;
  if (!local) return;
  try {
    if (local.kind === "article") openPage("article-detail", { id: local.id });
    else if (local.kind === "card") openPage("card-detail", { id: local.id });
    else
      void getProjectItemById(local.id).then(item => {
        const projectId = item?.projects[0];
        if (projectId) openPage("project-detail", { id: projectId, itemId: local.id });
      });
  } catch (error) {
    toast.show("error", errorText(error));
  }
}

export function PublicShareView() {
  return (
    <div className="mx-auto flex h-full min-h-0 w-full max-w-[1720px] flex-col px-4 pt-1 pb-4">
      <div className="bg-surface shadow-card rounded-tau-lg relative flex min-h-0 flex-1 flex-col overflow-hidden">
        <ShareManager />
      </div>
    </div>
  );
}

function ShareManager() {
  const { t, locale } = usePublicShareI18n();
  const [viewSourceId, setViewSourceId] = useState<string | undefined>(undefined);
  const query = usePublicShareOverview(viewSourceId);
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<StatusFilter>("all");
  const [typeFilter, setTypeFilter] = useState<TypeFilter>("all");
  const [sort, setSort] = useState<SortKey>("published");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [cancelledCollapsed, setCancelledCollapsed] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  const [pairing, setPairing] = useState(false);
  const [devicesOpen, setDevicesOpen] = useState(false);
  const [usageOpen, setUsageOpen] = useState(false);
  const [mergeSource, setMergeSource] = useState<
    PublicShareOverview["otherSources"][number] | null
  >(null);
  const [cancelRow, setCancelRow] = useState<PublicShareRow | null>(null);

  const publish = usePublicShareDialog();
  const cancel = useCancelPublicShare();
  const overview = query.data;
  const ready = overview?.state === "ready" || overview?.state === "offline";
  const offline = overview?.state === "offline";
  const devices = usePublicShareDevices(overview?.spaceId ?? null, overview?.state === "ready");
  const pending = usePublicSharePendingPairings(
    overview?.spaceId ?? null,
    overview?.state === "ready"
  );
  const bytes = (value: number) => formatShareBytes(value, locale);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    },
    []
  );

  // 当前检视的条目在刷新或切换来源后不再存在时自动收起页边注。
  useEffect(() => {
    if (!selectedId) return;
    const stillExists = (overview?.shares ?? []).some(item => item.shareId === selectedId);
    if (!stillExists) setSelectedId(null);
  }, [overview?.shares, selectedId]);

  const counts = useMemo(() => {
    const shares = overview?.shares ?? [];
    let pub = 0;
    let modified = 0;
    let disabled = 0;
    let cancelled = 0;
    for (const row of shares) {
      const state = getShareRowState(row);
      if (state === "public") {
        pub += 1;
        if (row.modified) modified += 1;
      } else if (state === "disabled") {
        disabled += 1;
      } else {
        cancelled += 1;
      }
    }
    return { all: shares.length, public: pub, modified, disabled, cancelled };
  }, [overview?.shares]);

  // 某个带计数的条件筛选清零后回退到「全部」，避免停在空筛选页。
  useEffect(() => {
    if (filter === "modified" && counts.modified === 0) setFilter("all");
    else if (filter === "disabled" && counts.disabled === 0) setFilter("all");
    else if (filter === "cancelled" && counts.cancelled === 0) setFilter("all");
  }, [counts.cancelled, counts.disabled, counts.modified, filter]);

  const rows = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return (overview?.shares ?? [])
      .filter(
        row =>
          !needle ||
          row.title.toLowerCase().includes(needle) ||
          row.url.toLowerCase().includes(needle)
      )
      .filter(row => typeFilter === "all" || row.contentType === typeFilter)
      .filter(row => {
        if (filter === "all") return true;
        const state = getShareRowState(row);
        if (filter === "modified") return state === "public" && row.modified;
        if (filter === "cancelled") return state === "cancelled" || state === "reclaiming";
        return state === filter;
      })
      .sort((left, right) => {
        if (sort === "bytes")
          return right.exclusiveBytes - left.exclusiveBytes || right.publishedAt - left.publishedAt;
        if (sort === "title") return left.title.localeCompare(right.title, locale);
        return right.publishedAt - left.publishedAt;
      });
  }, [filter, locale, overview?.shares, search, sort, typeFilter]);

  const selectedRow = useMemo(
    () => (overview?.shares ?? []).find(item => item.shareId === selectedId) ?? null,
    [overview?.shares, selectedId]
  );

  const handleCopy = (row: PublicShareRow) => {
    void copyShareUrl(row.url, t("toast.copied"));
    setCopiedId(row.shareId);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedId(current => (current === row.shareId ? null : current));
    }, 1500);
  };

  const activeCount = counts.public + counts.disabled;
  const splitCancelled = filter === "all";
  const primaryRows = splitCancelled ? rows.filter(row => row.authorState === "active") : rows;
  const cancelledRows = splitCancelled ? rows.filter(row => row.authorState === "cancelled") : [];
  const compactList = selectedRow !== null;

  const header = (
    <header className="border-line-2 flex flex-none flex-wrap items-center gap-x-3 gap-y-2 border-b px-8 pt-[18px] pb-3.5">
      <h1 className="text-tau-title-lg shrink-0 font-semibold tracking-[-0.015em] whitespace-nowrap">
        {t("page.title")}
      </h1>
      {overview && (
        <span
          className="bg-hover text-ink-2 inline-flex h-[23px] shrink-0 items-center gap-1.5 rounded-[7px] px-2 text-[12px]"
          title={t("list.library", { name: overview.libraryName })}
        >
          <Database className="size-3 shrink-0" strokeWidth={1.75} aria-hidden />
          <span className="max-w-[160px] truncate">{overview.libraryName}</span>
        </span>
      )}
      {ready && (
        <div className="text-tau-meta text-ink-2 flex min-w-0 items-center gap-1.5 whitespace-nowrap">
          <span className="text-ink-3" aria-hidden>
            ·
          </span>
          <span className="tabular-nums">{t("summary.activeCount", { count: activeCount })}</span>
          {counts.modified > 0 && (
            <>
              <span className="text-ink-3" aria-hidden>
                ·
              </span>
              <span className="text-warn font-medium tabular-nums">
                {t("summary.modifiedCount", { count: counts.modified })}
              </span>
            </>
          )}
        </div>
      )}
      <div className="ml-auto flex shrink-0 items-center gap-2">
        {ready && (
          <>
            <Input
              size="sm"
              lead={Search}
              clearable
              value={search}
              onChange={event => setSearch(event.currentTarget.value)}
              onKeyDown={event => {
                if (event.key === "Escape" && search) {
                  event.stopPropagation();
                  setSearch("");
                }
              }}
              placeholder={t("list.searchPlaceholder")}
              aria-label={t("list.searchPlaceholder")}
              className="w-0"
              wrapperClassName="w-[224px] max-w-full"
            />
            <span className="text-tau-micro text-ink-3 hidden whitespace-nowrap tabular-nums sm:inline">
              {offline
                ? t("list.offlineTag")
                : overview?.fetchedAt
                  ? t("list.fetchedAt", { time: formatShareTime(overview.fetchedAt, locale) })
                  : null}
            </span>
            <IconButton
              title={t("action.refresh")}
              aria-label={t("action.refresh")}
              disabled={query.isFetching}
              onClick={() => void query.refetch()}
            >
              <RefreshCw
                className={cn("size-[15px]", query.isFetching && "animate-spin")}
                strokeWidth={1.75}
              />
            </IconButton>
          </>
        )}
      </div>
    </header>
  );

  if (query.isPending) {
    return (
      <>
        {header}
        <div className="grid flex-1 place-items-center py-16">
          <Spinner />
        </div>
      </>
    );
  }

  if (query.error || !overview) {
    return (
      <>
        {header}
        <div className="grid flex-1 place-items-center px-8 py-12">
          <StateCard
            icon={CloudOff}
            tone="mute"
            title={t("list.errorTitle")}
            detail={errorText(query.error)}
          >
            <Button variant="primary" onClick={() => void query.refetch()}>
              {t("action.retry")}
            </Button>
          </StateCard>
        </div>
      </>
    );
  }

  const pendingList = pending.data ?? [];
  const spaceId = overview.spaceId;
  const hasNotices =
    !overview.current ||
    pendingList.length > 0 ||
    offline ||
    Boolean(ready && overview.usage?.overQuota) ||
    Boolean(ready && overview.spaceState === "banned") ||
    overview.unconfirmed.length > 0 ||
    overview.otherSources.length > 0;

  return (
    <>
      {header}

      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        <FadeScroll topFade={false} className="mb-3 min-h-0 flex-1 pr-[26px] pb-3 pl-8">
          <div className="flex min-h-full flex-col pt-4">
            {hasNotices && (
              <div className="mb-4 flex flex-none flex-col gap-2">
                {!overview.current && (
                  <NoticeStrip
                    tone="accent"
                    icon={History}
                    title={t("other.viewing")}
                    actions={
                      <Button size="sm" onClick={() => setViewSourceId(undefined)}>
                        {t("action.backToCurrent")}
                      </Button>
                    }
                  >
                    {t("other.viewingDetail")}
                  </NoticeStrip>
                )}

                {spaceId &&
                  pendingList.map(request => (
                    <PendingPairingNotice
                      key={request.pairingId}
                      spaceId={spaceId}
                      request={request}
                    />
                  ))}

                {offline && (
                  <NoticeStrip tone="info" icon={WifiOff}>
                    {t("list.offline", {
                      time: overview.fetchedAt ? formatShareTime(overview.fetchedAt, locale) : "—",
                    })}
                  </NoticeStrip>
                )}

                {ready && overview.usage?.overQuota && (
                  <NoticeStrip
                    tone="danger"
                    icon={HardDrive}
                    title={t("list.overQuota", {
                      used: bytes(
                        overview.usage.usedBytes +
                          overview.usage.reservedBytes +
                          overview.usage.reclaimingBytes
                      ),
                      quota: bytes(overview.usage.quotaBytes),
                    })}
                    actions={
                      <Button size="sm" onClick={() => setUsageOpen(true)}>
                        {t("action.usageDetail")}
                      </Button>
                    }
                  >
                    {t("list.overQuotaDetail")}
                  </NoticeStrip>
                )}

                {ready && overview.spaceState === "banned" && (
                  <NoticeStrip tone="danger" icon={ShieldOff} title={t("banned.title")}>
                    {t("banned.manageDetail")}
                  </NoticeStrip>
                )}

                {overview.unconfirmed.length > 0 && (
                  <NoticeStrip
                    tone="warn"
                    icon={CloudOff}
                    title={t("list.unconfirmed", { count: overview.unconfirmed.length })}
                  >
                    {overview.unconfirmed.map(item => item.title).join("、")}
                  </NoticeStrip>
                )}

                {overview.otherSources.map(source => (
                  <NoticeStrip
                    key={source.sourceId}
                    tone="accent"
                    icon={History}
                    title={
                      source.shareCount === null
                        ? t("other.titleUnknown")
                        : t("other.title", { count: source.shareCount })
                    }
                    actions={
                      <>
                        <Button size="sm" onClick={() => setViewSourceId(source.sourceId)}>
                          {t("action.view")}
                        </Button>
                        {overview.state === "ready" && (
                          <Button size="sm" onClick={() => setMergeSource(source)}>
                            {t("action.mergeEllipsis")}
                          </Button>
                        )}
                      </>
                    }
                  >
                    {t("other.detail")}
                  </NoticeStrip>
                ))}
              </div>
            )}

            {overview.state === "unlinked" && (
              <div className="grid flex-1 place-items-center py-8">
                <StateCard
                  icon={Earth}
                  tone="accent"
                  title={t("list.emptyTitle")}
                  detail={t("list.emptyDetail")}
                >
                  <Button size="sm" onClick={() => setPairing(true)}>
                    {t("list.linkOther")}
                  </Button>
                  <div className="border-line-1 rounded-tau-md mt-5 grid w-full grid-cols-1 gap-3 border px-4 py-3 text-left sm:grid-cols-3">
                    <div>
                      <b className="text-ink-1 block text-[12px] font-semibold">
                        {t("empty.step1Title")}
                      </b>
                      <span className="text-ink-3 mt-0.5 block text-[11.5px] leading-[1.45]">
                        {t("empty.step1Desc")}
                      </span>
                    </div>
                    <div>
                      <b className="text-ink-1 block text-[12px] font-semibold">
                        {t("empty.step2Title")}
                      </b>
                      <span className="text-ink-3 mt-0.5 block text-[11.5px] leading-[1.45]">
                        {t("empty.step2Desc")}
                      </span>
                    </div>
                    <div>
                      <b className="text-ink-1 block text-[12px] font-semibold">
                        {t("empty.step3Title")}
                      </b>
                      <span className="text-ink-3 mt-0.5 block text-[11.5px] leading-[1.45]">
                        {t("empty.step3Desc")}
                      </span>
                    </div>
                  </div>
                </StateCard>
              </div>
            )}

            {overview.state === "pairing" && overview.pairing && (
              <div className="grid flex-1 place-items-center py-8">
                <StateCard
                  icon={KeyRound}
                  tone="warn"
                  title={t("pairing.title")}
                  detail={t("pairing.lead")}
                >
                  <div className="border-line-1 bg-surface rounded-tau-md text-ink-1 my-1 border px-7 py-3 font-mono text-[26px] font-semibold tracking-[0.26em] tabular-nums">
                    {overview.pairing.code.slice(0, 3)} {overview.pairing.code.slice(3)}
                  </div>
                  <p className="text-tau-sm text-ink-3">
                    {t("pairing.waiting", {
                      time: formatShareTime(overview.pairing.expiresAt, locale),
                    })}
                  </p>
                  <div className="mt-2">
                    <Button size="sm" variant="primary" onClick={() => setPairing(true)}>
                      {t("action.linkDevice")}
                    </Button>
                  </div>
                </StateCard>
              </div>
            )}

            {overview.state === "needs-pairing" && (
              <div className="grid flex-1 place-items-center py-8">
                <StateCard
                  icon={KeyRound}
                  tone="warn"
                  title={t("pairing.needTitle")}
                  detail={t("pairing.needDetail", { library: overview.libraryName })}
                >
                  {overview.current && (
                    <Button variant="primary" onClick={() => setPairing(true)}>
                      {t("action.linkDevice")}
                    </Button>
                  )}
                </StateCard>
              </div>
            )}

            {overview.state === "revoked" && (
              <div className="grid flex-1 place-items-center py-8">
                <StateCard
                  icon={ShieldOff}
                  tone="danger"
                  title={t("list.revokedTitle")}
                  detail={t("list.revokedDetail")}
                >
                  {overview.current && (
                    <Button variant="primary" onClick={() => setPairing(true)}>
                      {t("action.relink")}
                    </Button>
                  )}
                </StateCard>
              </div>
            )}

            {overview.state === "error" && (
              <div className="grid flex-1 place-items-center py-8">
                <StateCard
                  icon={CloudOff}
                  tone="mute"
                  title={t("list.errorTitle")}
                  detail={overview.error?.message ?? t("list.errorDetail")}
                >
                  <Button variant="primary" onClick={() => void query.refetch()}>
                    {t("action.retry")}
                  </Button>
                </StateCard>
              </div>
            )}

            {ready && (
              <>
                {overview.usage && (
                  <SpaceLedgerBand
                    usage={overview.usage}
                    devices={devices.data}
                    offline={offline}
                    pendingCount={pendingList.length}
                    onOpenUsage={() => setUsageOpen(true)}
                    onOpenDevices={() => setDevicesOpen(true)}
                  />
                )}

                {overview.shares.length === 0 ? (
                  <div className="grid flex-1 place-items-center py-10">
                    <StateCard
                      icon={Earth}
                      tone="accent"
                      title={t("list.emptyTitle")}
                      detail={t("list.emptyDetail")}
                    />
                  </div>
                ) : (
                  <>
                    <div className="mb-2.5 flex flex-none flex-wrap items-center gap-2">
                      <div
                        className="flex flex-wrap items-center gap-1.5"
                        role="group"
                        aria-label={t("list.filter")}
                      >
                        <FilterPill
                          active={filter === "all"}
                          onClick={() => setFilter("all")}
                          label={t("filter.allShort")}
                          count={counts.all}
                        />
                        <FilterPill
                          active={filter === "public"}
                          onClick={() => setFilter("public")}
                          label={t("filter.public")}
                          count={counts.public}
                        />
                        {counts.modified > 0 && (
                          <FilterPill
                            active={filter === "modified"}
                            onClick={() => setFilter("modified")}
                            label={t("filter.modified")}
                            count={counts.modified}
                            className={filter === "modified" ? undefined : "text-warn"}
                          />
                        )}
                        {counts.disabled > 0 && (
                          <FilterPill
                            active={filter === "disabled"}
                            onClick={() => setFilter("disabled")}
                            label={t("filter.disabled")}
                            count={counts.disabled}
                            className={filter === "disabled" ? undefined : "text-danger"}
                          />
                        )}
                        {counts.cancelled > 0 && (
                          <FilterPill
                            active={filter === "cancelled"}
                            onClick={() => setFilter("cancelled")}
                            label={t("filter.cancelled")}
                            count={counts.cancelled}
                          />
                        )}
                      </div>

                      <div className="ml-auto flex items-center gap-1">
                        <Menu
                          align="end"
                          trigger={
                            <Button
                              variant="ghost"
                              size="sm"
                              icon={FilterIcon}
                              aria-label={t("list.type.label")}
                            >
                              {typeFilter === "all"
                                ? t("list.type.all")
                                : t(TYPE_LABEL_KEY[typeFilter])}
                              <ChevronDown className="text-ink-3 size-3.5" strokeWidth={1.75} />
                            </Button>
                          }
                        >
                          {(
                            [
                              ["all", t("list.type.all"), FilterIcon],
                              ["card", t("type.card"), Layers],
                              ["article", t("type.article"), FileText],
                              ["doc", t("type.doc"), FolderKanban],
                            ] as const
                          ).map(([value, label, Icon]) => {
                            const active = typeFilter === value;
                            return (
                              <Menu.Item
                                key={value}
                                icon={
                                  <Icon
                                    className={cn("size-[15px]", active && "text-accent")}
                                    strokeWidth={1.75}
                                  />
                                }
                                className={active ? "text-accent-text font-medium" : undefined}
                                onSelect={() => setTypeFilter(value)}
                              >
                                {label}
                              </Menu.Item>
                            );
                          })}
                        </Menu>

                        <Menu
                          align="end"
                          trigger={
                            <Button
                              variant="ghost"
                              size="sm"
                              icon={ArrowDownUp}
                              aria-label={t("list.sort.label")}
                            >
                              {t(`list.sort.${sort}`)}
                              <ChevronDown className="text-ink-3 size-3.5" strokeWidth={1.75} />
                            </Button>
                          }
                        >
                          {(["published", "bytes", "title"] as const).map(value => {
                            const active = sort === value;
                            return (
                              <Menu.Item
                                key={value}
                                icon={
                                  active ? (
                                    <Check className="text-accent size-[15px]" strokeWidth={1.75} />
                                  ) : (
                                    <ArrowDownUp className="size-[15px]" strokeWidth={1.75} />
                                  )
                                }
                                className={active ? "text-accent-text font-medium" : undefined}
                                onSelect={() => setSort(value)}
                              >
                                {t(`list.sort.${value}`)}
                              </Menu.Item>
                            );
                          })}
                        </Menu>
                      </div>
                    </div>

                    {rows.length === 0 ? (
                      <div className="grid flex-1 place-items-center py-12">
                        <StateCard
                          icon={Search}
                          tone="mute"
                          title={t("list.noMatch")}
                          detail={t("list.noMatchHint")}
                        >
                          <Button
                            size="sm"
                            onClick={() => {
                              setSearch("");
                              setFilter("all");
                              setTypeFilter("all");
                            }}
                          >
                            {t("list.resetFilters")}
                          </Button>
                        </StateCard>
                      </div>
                    ) : (
                      <div
                        role="table"
                        aria-label={t("list.title")}
                        className="-mx-2.5 flex flex-col"
                      >
                        <div
                          role="row"
                          className={cn(
                            "bg-surface text-tau-sm text-ink-3 sticky top-0 z-[2] grid h-8 items-center px-3 shadow-[0_1px_0_var(--tau-line-2)]",
                            listGridClass(compactList)
                          )}
                        >
                          <span role="columnheader">{t("list.col.content")}</span>
                          <span role="columnheader">{t("list.col.state")}</span>
                          <span role="columnheader" className="hidden md:block">
                            <SortHeader
                              label={t("list.col.published")}
                              active={sort === "published"}
                              onSort={() => setSort("published")}
                            />
                          </span>
                          <span role="columnheader" className="hidden justify-self-end md:block">
                            <SortHeader
                              label={t("list.col.exclusiveSpace")}
                              active={sort === "bytes"}
                              onSort={() => setSort("bytes")}
                            />
                          </span>
                          <span role="columnheader" />
                        </div>

                        {primaryRows.length > 0 && (
                          <div className="mt-1.5 flex flex-col gap-1">
                            {primaryRows.map(row => (
                              <ShareRowView
                                key={row.shareId}
                                row={row}
                                t={t}
                                locale={locale}
                                offline={offline}
                                compact={compactList}
                                selected={selectedId === row.shareId}
                                copied={copiedId === row.shareId}
                                onSelect={() =>
                                  setSelectedId(current =>
                                    current === row.shareId ? null : row.shareId
                                  )
                                }
                                onInspect={() => setSelectedId(row.shareId)}
                                onCopy={() => handleCopy(row)}
                                onUpdate={() =>
                                  row.local &&
                                  publish.open({ kind: row.local.kind, id: row.local.id })
                                }
                                onCancel={() => setCancelRow(row)}
                              />
                            ))}
                          </div>
                        )}

                        {cancelledRows.length > 0 && (
                          <div className="border-line-2 mt-5 border-t pt-3.5">
                            <button
                              type="button"
                              onClick={() => setCancelledCollapsed(prev => !prev)}
                              aria-expanded={!cancelledCollapsed}
                              className="text-ink-2 hover:text-ink-1 flex w-full items-center gap-1.5 px-3 pb-1.5 text-left text-[12px] font-semibold transition-colors"
                            >
                              <ChevronDown
                                className={cn(
                                  "text-ink-3 size-3.5 transition-transform duration-150",
                                  cancelledCollapsed && "-rotate-90"
                                )}
                                strokeWidth={1.75}
                                aria-hidden
                              />
                              <span>{t("list.cancelledSection")}</span>
                              <span className="text-ink-3 font-medium tabular-nums">
                                {cancelledRows.length}
                              </span>
                              <span className="text-ink-3 ml-1.5 truncate text-[11.5px] font-normal">
                                {t("list.cancelledHint")}
                              </span>
                            </button>
                            {!cancelledCollapsed && (
                              <div className="mt-1 flex flex-col gap-1">
                                {cancelledRows.map(row => (
                                  <ShareRowView
                                    key={row.shareId}
                                    row={row}
                                    t={t}
                                    locale={locale}
                                    offline={offline}
                                    compact={compactList}
                                    selected={selectedId === row.shareId}
                                    copied={copiedId === row.shareId}
                                    onSelect={() =>
                                      setSelectedId(current =>
                                        current === row.shareId ? null : row.shareId
                                      )
                                    }
                                    onInspect={() => setSelectedId(row.shareId)}
                                    onCopy={() => handleCopy(row)}
                                    onUpdate={() =>
                                      row.local &&
                                      publish.open({ kind: row.local.kind, id: row.local.id })
                                    }
                                    onCancel={() => setCancelRow(row)}
                                  />
                                ))}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    )}

                    <div className="mt-auto pt-5">
                      <p className="border-line-2 text-ink-3 flex items-center gap-2 border-t pt-3 text-[12px]">
                        <Sparkles className="size-3.5 shrink-0" strokeWidth={1.75} aria-hidden />
                        <span>{t("list.footnote")}</span>
                      </p>
                    </div>
                  </>
                )}
              </>
            )}
          </div>
        </FadeScroll>

        <ShareInspectorPane
          row={selectedRow}
          offline={offline}
          onClose={() => setSelectedId(null)}
          onOpenOriginal={openOriginal}
          onUpdate={row => row.local && publish.open({ kind: row.local.kind, id: row.local.id })}
          onCancel={row => setCancelRow(row)}
        />
      </div>

      {publish.dialog}
      <PairingDialog open={pairing} onOpenChange={setPairing} onLinked={() => setPairing(false)} />
      {overview.spaceId && (
        <DevicesDialog
          open={devicesOpen}
          onOpenChange={setDevicesOpen}
          spaceId={overview.spaceId}
        />
      )}
      {overview.usage && (
        <UsageDetailDialog
          open={usageOpen}
          onOpenChange={setUsageOpen}
          usage={overview.usage}
          snapshotCount={overview.shares.filter(row => row.authorState === "active").length}
        />
      )}
      {mergeSource && overview.usage && (
        <MergeDialog
          open
          onOpenChange={open => !open && setMergeSource(null)}
          source={mergeSource}
          current={{
            libraryName: overview.libraryName,
            count: overview.shares.filter(row => row.authorState === "active").length,
            usedBytes: overview.usage.usedBytes,
            quotaBytes: overview.usage.quotaBytes,
          }}
        />
      )}
      {cancelRow && (
        <ConfirmDialog
          open
          onOpenChange={open => !open && setCancelRow(null)}
          danger
          title={t("cancel.title", { title: cancelRow.title })}
          description={
            <CancelImpact
              t={t}
              url={cancelRow.url}
              exclusiveBytes={cancelRow.exclusiveBytes}
              bytes={bytes}
            />
          }
          confirmText={t("action.cancelShare")}
          cancelText={t("action.keep")}
          onConfirm={async () => {
            try {
              await cancel.mutateAsync({
                viewSourceId: overview.current ? "" : overview.sourceId,
                shareId: cancelRow.shareId,
                revision: cancelRow.revision,
              });
              toast.show("success", t("toast.cancelled"));
              setCancelRow(null);
            } catch (error) {
              toast.show("error", errorText(error));
            }
          }}
        />
      )}
    </>
  );
}

function listGridClass(compact: boolean) {
  return compact
    ? "grid-cols-[minmax(0,1fr)_86px_96px] gap-2.5 md:grid-cols-[minmax(190px,1fr)_86px_108px_72px_104px]"
    : "grid-cols-[minmax(0,1fr)_88px_104px] gap-3.5 md:grid-cols-[minmax(240px,1fr)_92px_128px_82px_116px]";
}

/** 已授权设备收到的关联请求内联提示：核对配对码一致后就地同意或拒绝。 */
function PendingPairingNotice({ spaceId, request }: { spaceId: string; request: PendingPairing }) {
  const { t } = usePublicShareI18n();
  const { commands } = usePublicShareCommands();
  const invalidate = useInvalidatePublicShare();
  const [busy, setBusy] = useState<"approve" | "reject" | null>(null);

  const decide = async (approve: boolean) => {
    setBusy(approve ? "approve" : "reject");
    try {
      await commands.decidePublicSharePairing(spaceId, request.pairingId, approve, request.code);
      toast.show(
        "success",
        t(approve ? "approve.approved" : "approve.rejected", { device: request.deviceName })
      );
      void invalidate();
    } catch (error) {
      toast.show("error", errorText(error));
    } finally {
      setBusy(null);
    }
  };

  return (
    <NoticeStrip
      tone="warn"
      icon={KeyRound}
      title={
        <>
          <span>{t("pending.inlineTitle", { device: request.deviceName })}</span>
          <span className="bg-warn-soft text-ink-1 rounded-[6px] px-2 py-px font-mono text-[12.5px] font-semibold tracking-[0.14em] tabular-nums">
            {request.code.slice(0, 3)} {request.code.slice(3)}
          </span>
        </>
      }
      actions={
        <>
          <Button
            size="sm"
            variant="ghost"
            disabled={busy !== null}
            loading={busy === "reject"}
            onClick={() => void decide(false)}
          >
            {t("action.reject")}
          </Button>
          <Button
            size="sm"
            variant="primary"
            disabled={busy !== null}
            loading={busy === "approve"}
            onClick={() => void decide(true)}
          >
            {t("action.approve")}
          </Button>
        </>
      }
    >
      {t("approve.hint", { device: request.deviceName })}
    </NoticeStrip>
  );
}

/** 顶部双格细描边概览条：收拢分享空间与可管理设备，不叠阴影、不用深底凹槽。 */
function SpaceLedgerBand({
  usage,
  devices,
  offline,
  pendingCount,
  onOpenUsage,
  onOpenDevices,
}: {
  usage: SpaceUsage;
  devices?: SpaceDevice[];
  offline: boolean;
  pendingCount: number;
  onOpenUsage: () => void;
  onOpenDevices: () => void;
}) {
  const { t, locale } = usePublicShareI18n();
  const bytes = (value: number) => formatShareBytes(value, locale);
  const occupied = usage.usedBytes + usage.reservedBytes + usage.reclaimingBytes;
  const remaining = Math.max(0, usage.quotaBytes - occupied);

  const subParts: ReactNode[] = [];
  if (usage.breakdown.snapshots > 0)
    subParts.push(
      <span key="snap">{t("ledger.snapshots", { size: bytes(usage.breakdown.snapshots) })}</span>
    );
  if (usage.breakdown.images > 0)
    subParts.push(
      <span key="img">{t("ledger.images", { size: bytes(usage.breakdown.images) })}</span>
    );
  if (usage.breakdown.customPlugins > 0)
    subParts.push(
      <span key="plg">{t("ledger.plugins", { size: bytes(usage.breakdown.customPlugins) })}</span>
    );
  if (usage.reservedBytes > 0)
    subParts.push(
      <span key="res">{t("usage.reserved", { size: bytes(usage.reservedBytes) })}</span>
    );
  if (usage.reclaimingBytes > 0)
    subParts.push(
      <span key="rec" className="inline-flex items-center gap-1">
        <i className="bg-ink-3 inline-block size-1.5 rounded-full opacity-60" aria-hidden />
        {t("usage.reclaiming", { size: bytes(usage.reclaimingBytes) })}
      </span>
    );
  if (!usage.overQuota && subParts.length <= 2)
    subParts.push(<span key="rem">{t("ledger.remaining", { size: bytes(remaining) })}</span>);

  const orderedDevices = useMemo(
    () => [...(devices ?? [])].sort((a, b) => Number(b.current) - Number(a.current)),
    [devices]
  );

  return (
    <section
      aria-label={t("usage.title")}
      className="border-line-1 bg-surface rounded-tau-md mb-4 grid flex-none grid-cols-1 border lg:grid-cols-[minmax(0,1.38fr)_minmax(248px,1fr)]"
    >
      <div className="flex min-w-0 flex-col gap-2 px-4 py-3">
        <div className="flex items-center gap-2 text-[12.5px]">
          <span className="text-ink-1 inline-flex items-center gap-1.5 font-semibold">
            <HardDrive className="text-ink-3 size-3.5 shrink-0" strokeWidth={1.75} aria-hidden />
            {t("usage.title")}
          </span>
          <span className="text-ink-2 ml-auto tabular-nums">
            <b className={cn("font-semibold", usage.overQuota ? "text-danger" : "text-ink-1")}>
              {bytes(occupied)}
            </b>{" "}
            / {bytes(usage.quotaBytes)}
          </span>
          <button
            type="button"
            onClick={onOpenUsage}
            className="text-accent-text hover:bg-accent-soft -mr-1 inline-flex items-center gap-0.5 rounded-[6px] px-1.5 py-0.5 text-[12px] font-medium transition-colors"
          >
            {t("action.usageDetail")}
            <ChevronRight className="size-3" strokeWidth={1.75} aria-hidden />
          </button>
        </div>
        <UsageTrack usage={usage} ariaLabel={t("usage.title")} />
        {subParts.length > 0 && (
          <div className="text-ink-3 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11.5px] tabular-nums">
            {subParts.map((part, index) => (
              <Fragment key={index}>
                {index > 0 && <span aria-hidden>·</span>}
                {part}
              </Fragment>
            ))}
          </div>
        )}
      </div>

      <div className="border-line-2 flex min-w-0 flex-col gap-2 border-t px-4 py-3 lg:border-t-0 lg:border-l">
        <div className="flex items-center gap-2 text-[12.5px]">
          <span className="text-ink-1 inline-flex items-center gap-1.5 font-semibold">
            <Laptop className="text-ink-3 size-3.5 shrink-0" strokeWidth={1.75} aria-hidden />
            {t("ledger.devicesTitle")}
          </span>
          {!offline && devices && (
            <>
              <span className="text-ink-2 ml-auto tabular-nums">
                {t("ledger.deviceCount", { count: devices.length })}
              </span>
              <button
                type="button"
                onClick={onOpenDevices}
                className="text-accent-text hover:bg-accent-soft -mr-1 inline-flex items-center gap-0.5 rounded-[6px] px-1.5 py-0.5 text-[12px] font-medium transition-colors"
              >
                {t("ledger.manage")}
                <ChevronRight className="size-3" strokeWidth={1.75} aria-hidden />
              </button>
            </>
          )}
        </div>
        {offline ? (
          <p className="text-ink-3 text-[12px]">{t("ledger.devicesOffline")}</p>
        ) : (
          <div className="flex flex-wrap items-center gap-1.5">
            {orderedDevices.slice(0, 3).map(device => (
              <span
                key={device.deviceId}
                title={device.name}
                className={cn(
                  "bg-hover inline-flex h-6 max-w-[180px] items-center gap-1.5 rounded-[7px] px-2 text-[12px]",
                  device.current ? "text-ink-1 font-medium" : "text-ink-2"
                )}
              >
                {device.current && (
                  <i className="bg-ok block size-1.5 shrink-0 rounded-full" aria-hidden />
                )}
                <span className="truncate">
                  {device.current ? `${t("row.thisDevice")} · ${device.name}` : device.name}
                </span>
              </span>
            ))}
            {orderedDevices.length > 3 && (
              <button
                type="button"
                onClick={onOpenDevices}
                className="bg-hover text-ink-2 hover:text-ink-1 inline-flex h-6 items-center rounded-[7px] px-2 text-[12px] tabular-nums transition-colors"
              >
                +{orderedDevices.length - 3}
              </button>
            )}
            {pendingCount > 0 && (
              <span className="bg-warn-soft text-warn inline-flex h-6 items-center rounded-[7px] px-2 text-[12px] font-medium tabular-nums">
                {t("ledger.pendingCount", { count: pendingCount })}
              </span>
            )}
          </div>
        )}
      </div>
    </section>
  );
}

const STATE_TONE = {
  accent: "bg-accent-soft text-accent-text",
  warn: "bg-warn-soft text-warn",
  danger: "bg-danger-soft text-danger",
  mute: "bg-hover text-ink-2",
} as const;

function StateCard({
  icon: Icon,
  tone = "accent",
  title,
  detail,
  children,
}: {
  icon: LucideIcon;
  tone?: keyof typeof STATE_TONE;
  title: string;
  detail?: string;
  children?: ReactNode;
}) {
  return (
    <div className="flex w-full max-w-[440px] flex-col items-center gap-2 text-center">
      <span
        className={cn("mb-1 grid size-[52px] place-items-center rounded-[16px]", STATE_TONE[tone])}
        aria-hidden
      >
        <Icon className="size-6" strokeWidth={1.5} />
      </span>
      <h2 className="text-ink-1 text-[15.5px] font-semibold">{title}</h2>
      {detail && <p className="text-tau-body text-ink-2 leading-[1.6]">{detail}</p>}
      {children && <div className="mt-2 flex w-full flex-col items-center gap-2">{children}</div>}
    </div>
  );
}

function ShareRowView({
  row,
  t,
  locale,
  offline,
  compact,
  selected,
  copied,
  onSelect,
  onInspect,
  onCopy,
  onUpdate,
  onCancel,
}: {
  row: PublicShareRow;
  t: PublicShareT;
  locale: string;
  offline: boolean;
  compact: boolean;
  selected: boolean;
  copied: boolean;
  onSelect: () => void;
  onInspect: () => void;
  onCopy: () => void;
  onUpdate: () => void;
  onCancel: () => void;
}) {
  const state = getShareRowState(row);
  const active = row.authorState === "active";
  const canUpdate = active && state !== "disabled" && Boolean(row.local) && !offline;
  const updateTitle = !row.local
    ? t("row.noLocalUpdate")
    : offline
      ? t("row.offlineUpdate")
      : t("action.update");
  const typeLabel = t(TYPE_LABEL_KEY[row.contentType]);
  const shortUrl = displayShareUrl(row.url);
  const deviceLabel = row.publishedHere ? t("row.thisDevice") : row.publishedByDevice.name;

  const subParts: ReactNode[] = [];
  if (state === "public") {
    subParts.push(
      <button
        key="url"
        type="button"
        title={t("action.copyLink")}
        onClick={event => {
          event.stopPropagation();
          onCopy();
        }}
        className="font-tau-mono text-ink-3 hover:text-accent-text max-w-[230px] min-w-0 shrink truncate text-left hover:underline hover:underline-offset-2"
      >
        {shortUrl}
      </button>
    );
    subParts.push(
      <span key="type" className="shrink-0 whitespace-nowrap">
        {typeLabel}
      </span>
    );
    if (!row.local) {
      subParts.push(
        <span
          key="nolocal"
          className="text-warn inline-flex shrink-0 items-center gap-1 whitespace-nowrap"
        >
          <FileQuestion className="size-3" strokeWidth={1.75} aria-hidden />
          {t("row.noLocal")}
        </span>
      );
    } else if (row.sharedResourceCount > 0) {
      subParts.push(
        <span key="shared" className="min-w-0 truncate">
          {t("row.sharedInline", { count: row.sharedResourceCount })}
        </span>
      );
    }
  } else if (state === "disabled") {
    subParts.push(
      <span
        key="url"
        className="font-tau-mono max-w-[190px] min-w-0 shrink truncate line-through opacity-75"
      >
        {shortUrl}
      </span>
    );
    subParts.push(
      <span key="type" className="shrink-0 whitespace-nowrap">
        {typeLabel}
      </span>
    );
    subParts.push(
      <span key="reason" className="text-danger min-w-0 flex-1 truncate">
        {t("row.disabledReason", { reason: row.moderation.reason || t("disabled.noReason") })}
      </span>
    );
  } else if (state === "reclaiming") {
    subParts.push(
      <span key="gone" className="shrink-0 whitespace-nowrap">
        {t("row.linkGone")}
      </span>
    );
    subParts.push(
      <span key="type" className="shrink-0 whitespace-nowrap">
        {typeLabel}
      </span>
    );
    subParts.push(
      <span key="rec" className="min-w-0 truncate">
        {t("row.reclaimingHint")}
      </span>
    );
  } else {
    subParts.push(
      <span key="gone" className="shrink-0 whitespace-nowrap">
        {t("row.linkGone")}
      </span>
    );
    subParts.push(
      <span key="type" className="shrink-0 whitespace-nowrap">
        {typeLabel}
      </span>
    );
  }

  return (
    <div
      role="row"
      tabIndex={0}
      aria-selected={selected}
      onClick={onSelect}
      onKeyDown={event => {
        if (event.key === "Enter" && event.target === event.currentTarget) onSelect();
      }}
      className={cn(
        "rounded-tau-md ease-tau-out grid min-h-[58px] cursor-pointer items-center px-3 py-2 outline-none transition-[background-color,box-shadow,opacity] duration-150 focus-visible:shadow-[var(--tau-focus-ring)]",
        listGridClass(compact),
        selected
          ? "bg-selected shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--tau-accent)_22%,transparent)]"
          : "hover:bg-hover",
        !active && !selected && "opacity-75 hover:opacity-100"
      )}
    >
      <div role="cell" className="flex min-w-0 items-center gap-3">
        <ContentTypeIcon type={row.contentType} active={selected} title={typeLabel} />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <span
              className={cn(
                "truncate text-[13.5px] font-medium",
                active ? "text-ink-1" : "text-ink-2"
              )}
            >
              {row.title}
            </span>
            {row.modified && active && (
              <span className="bg-warn-soft text-warn inline-flex h-[19px] shrink-0 items-center rounded-full px-2 text-[11px] font-medium whitespace-nowrap">
                {t("mark.modified")}
              </span>
            )}
          </div>
          <div className="text-ink-3 mt-0.5 flex min-w-0 items-center gap-1.5 text-[11.5px]">
            {subParts.map((part, index) => (
              <Fragment key={index}>
                {index > 0 && <span aria-hidden>·</span>}
                {part}
              </Fragment>
            ))}
          </div>
        </div>
      </div>

      <span role="cell">
        <StatusPill state={state} />
      </span>

      <div role="cell" className="hidden min-w-0 flex-col md:flex">
        <span className="text-tau-meta text-ink-2 leading-[1.35] tabular-nums">
          {formatShareDate(row.publishedAt, locale)}
        </span>
        <span className="text-ink-3 truncate text-[11.5px]" title={deviceLabel}>
          {deviceLabel}
        </span>
      </div>

      <div role="cell" className="hidden flex-col items-end text-right md:flex">
        <span
          className={cn(
            "text-tau-meta leading-[1.35] tabular-nums",
            row.exclusiveBytes === 0 ? "text-ink-3" : "text-ink-2"
          )}
        >
          {formatShareBytes(row.exclusiveBytes, locale)}
        </span>
        {active && row.sharedResourceCount > 0 && (
          <span className="text-ink-3 text-[11px] tabular-nums">
            {t("row.sharedShort", { count: row.sharedResourceCount })}
          </span>
        )}
      </div>

      <div
        role="cell"
        className="flex items-center justify-end gap-0.5"
        onClick={event => event.stopPropagation()}
      >
        {row.modified && canUpdate && (
          <button
            type="button"
            title={updateTitle}
            onClick={onUpdate}
            className="bg-accent-soft text-accent-text hover:bg-accent hover:text-ink-inverse inline-flex h-6 shrink-0 items-center rounded-[7px] px-2 text-[11.5px] font-medium transition-colors duration-150"
          >
            {t("row.updateShort")}
          </button>
        )}
        {active && state !== "disabled" && (
          <IconButton
            className={cn("size-[26px] rounded-[7px]", copied && "text-ok")}
            title={t("action.copyLink")}
            aria-label={t("action.copyLink")}
            onClick={onCopy}
          >
            <ShareIcon icon={copied ? Check : Copy} className="size-3.5" />
          </IconButton>
        )}
        {state === "disabled" && (
          <IconButton
            className="size-[26px] rounded-[7px]"
            title={row.moderation.reason ?? t("state.disabled")}
            aria-label={t("row.disabledInfo")}
            onClick={onInspect}
          >
            <ShareIcon icon={Info} className="size-3.5" />
          </IconButton>
        )}
        <Menu
          align="end"
          trigger={
            <IconButton
              className="size-[26px] rounded-[7px]"
              title={t("action.more")}
              aria-label={t("action.more")}
            >
              <ShareIcon icon={MoreHorizontal} className="size-[15px]" />
            </IconButton>
          }
        >
          {active && (
            <>
              <Menu.Item
                icon={<ShareIcon icon={ExternalLink} />}
                onSelect={() => void openExternal(row.url)}
              >
                {t("action.openInBrowser")}
              </Menu.Item>
              <Menu.Item icon={<ShareIcon icon={Copy} />} onSelect={onCopy}>
                {t("action.copyLink")}
              </Menu.Item>
              <Menu.Item
                icon={<ShareIcon icon={CloudUpload} />}
                disabled={!canUpdate}
                onSelect={onUpdate}
              >
                {t("action.update")}
              </Menu.Item>
              <Menu.Separator />
            </>
          )}
          <Menu.Item
            icon={<ShareIcon icon={FileText} />}
            disabled={!row.local}
            onSelect={() => openOriginal(row)}
          >
            {t("action.openOriginal")}
          </Menu.Item>
          <Menu.Item icon={<ShareIcon icon={HardDrive} />} onSelect={onInspect}>
            {t("action.viewUsage")}
          </Menu.Item>
          {active && (
            <>
              <Menu.Separator />
              <Menu.Item
                danger
                icon={<ShareIcon icon={Link2Off} />}
                disabled={offline}
                onSelect={onCancel}
              >
                {t("action.cancelShareEllipsis")}
              </Menu.Item>
            </>
          )}
        </Menu>
      </div>
    </div>
  );
}

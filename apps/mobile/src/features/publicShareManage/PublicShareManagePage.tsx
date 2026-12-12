// 公开分享全局管理页（「我的 → 协作 → 公开分享」）：
// 顶部采用单行配对提醒条（点击弹出聚焦审批浮层）+ 内联三项明细的 10 MB 额度卡（零框按钮）+ 原生「已授权设备」分组行；
// 平板下列表自动双列，所有浮层由 BottomSheet / ActionSheet 自动居中卡片化。

import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { skipToken, useQuery, useQueryClient } from "@tanstack/react-query";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  ChevronRight,
  Copy,
  Ellipsis,
  ExternalLink,
  FileText,
  FolderOpen,
  Globe,
  KeyRound,
  Laptop,
  Layers,
  Loader2,
  RefreshCw,
  Search,
  Smartphone,
  Trash2,
  WifiOff,
} from "lucide-react";
import { ActionSheet } from "../../components/ActionSheet";
import { BottomSheet } from "../../components/BottomSheet";
import { MobileConfirmDialog } from "../../components/MobileConfirmDialog";
import { PageHeader, PageHeaderButton } from "../../components/PageHeader";
import { toast } from "../../components/toast";
import { useNavigator } from "../../router";
import { activeDatabase, databaseReplacementState } from "../../services/database-runtime";
import * as tauri from "../../services/tauri";
import type {
  PublicShareManageItem,
  PublicShareOverviewResponse,
  PublicSharePendingPairing,
  PublicShareSpaceDevice,
} from "../../services/tauri";
import {
  formatPairingCountdown,
  formatShareBytes,
  publicShareKeys,
  usePublicShareLibraryScope,
} from "../contentExport/publicShare";
import { usePublicShareManageI18n } from "./i18n";

type StatusFilter = "all" | "public" | "disabled" | "cancelled";

const DEFAULT_QUOTA_BYTES = 10_000_000;
const PAIRING_POLL_MS = 3000;

const EMPTY_SHARES: PublicShareManageItem[] = [];

function deriveShareStatus(item: PublicShareManageItem): Exclude<StatusFilter, "all"> {
  if (item.authorState === "cancelled") return "cancelled";
  if (item.moderation.state === "disabled") return "disabled";
  return "public";
}

function formatRelative(ts: number, locale: string, justNow: string): string {
  const diff = Date.now() - ts;
  if (diff < 60_000) return justNow;
  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: "always" });
  if (diff < 3_600_000) return rtf.format(-Math.floor(diff / 60_000), "minute");
  if (diff < 86_400_000) return rtf.format(-Math.floor(diff / 3_600_000), "hour");
  return rtf.format(-Math.floor(diff / 86_400_000), "day");
}

function formatDate(ts: number, locale: string): string {
  return new Intl.DateTimeFormat(locale, {
    year: "numeric",
    month: "short",
    day: "numeric",
  }).format(ts);
}

async function copyText(text: string): Promise<void> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.select();
  try {
    if (!document.execCommand("copy")) throw new Error("COPY_FAILED");
  } finally {
    textarea.remove();
  }
}

function errorCode(error: unknown) {
  if (error && typeof error === "object" && "code" in error) return String(error.code);
  return typeof error === "string" ? error.split(":")[0] : "";
}

export function PublicShareManagePage() {
  const scope = usePublicShareLibraryScope();
  if (scope.active || !scope.database) return null;
  return (
    <PublicShareManageContent
      key={JSON.stringify([scope.database, scope.version])}
      database={scope.database}
      version={scope.version}
    />
  );
}

function PublicShareManageContent({ database, version }: { database: string; version: number }) {
  const { t, locale } = usePublicShareManageI18n();
  const navigator = useNavigator();
  const queryClient = useQueryClient();
  const queryKey = useMemo(() => publicShareKeys.overview(database, version), [database, version]);
  const revision = useRef(0);
  const mounted = useRef(false);
  const isCurrent = useCallback(
    () =>
      mounted.current &&
      activeDatabase() === database &&
      databaseReplacementState(database).version === version,
    [database, version]
  );

  const [overview, setOverview] = useState<PublicShareOverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [queryText, setQueryText] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");

  const [activePairing, setActivePairing] = useState<PublicSharePendingPairing | null>(null);
  const [pairingBusy, setPairingBusy] = useState<"approve" | "reject" | null>(null);
  const [devicesOpen, setDevicesOpen] = useState(false);
  const [revokeTarget, setRevokeTarget] = useState<PublicShareSpaceDevice | null>(null);
  const [revokeBusy, setRevokeBusy] = useState(false);
  const [menuShare, setMenuShare] = useState<PublicShareManageItem | null>(null);
  const [cancelTarget, setCancelTarget] = useState<PublicShareManageItem | null>(null);
  const [cancelBusy, setCancelBusy] = useState(false);
  const [startPairingBusy, setStartPairingBusy] = useState(false);
  const [nowTick, setNowTick] = useState(() => Date.now());

  // 写操作已经成功时，即使后续刷新断网，入口徽标也应立即反映本地结果。
  useEffect(() => {
    if (!overview || !isCurrent()) return;
    void queryClient.cancelQueries({ queryKey });
    queryClient.setQueryData(queryKey, overview);
  }, [isCurrent, overview, queryClient, queryKey]);

  const fetchOverview = useCallback(async () => {
    if (!isCurrent()) return;
    const request = ++revision.current;
    setRefreshing(true);
    try {
      const next = await tauri.publicShareOverview({ refresh: true });
      if (!isCurrent() || request !== revision.current) return;
      setOverview(next);
    } catch {
      if (!isCurrent() || request !== revision.current) return;
      setOverview(prev =>
        prev ? { ...prev, status: "error", pendingPairings: [], pairing: null, error: null } : null
      );
      void queryClient.invalidateQueries({ queryKey });
    } finally {
      if (isCurrent() && request === revision.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [isCurrent, queryClient, queryKey]);

  useEffect(() => {
    mounted.current = true;
    void fetchOverview();
    return () => {
      mounted.current = false;
      revision.current += 1;
    };
  }, [fetchOverview]);

  const syncContent = () => {
    for (const kind of ["state", "status"]) {
      void queryClient.invalidateQueries({ queryKey: ["public-share", database, version, kind] });
    }
  };
  const outgoingPairing = overview?.status === "pairing" ? overview.pairing : null;
  const pairingId = outgoingPairing?.pairingId;
  const expiresAt = outgoingPairing?.expiresAt;
  const sourceId = overview?.sourceId;
  const finishPairing = useEffectEvent((state: "approved" | "rejected" | "expired") => {
    if (state === "approved") {
      toast.success(t("empty.pairingApproved"));
      syncContent();
    } else {
      toast.warning(t(state === "expired" ? "empty.pairingExpired" : "empty.pairingRejected"));
    }
    void fetchOverview();
  });
  const [pollFailed, setPollFailed] = useState(false);
  useEffect(() => {
    if (!pairingId || !expiresAt || !sourceId || startPairingBusy) return;
    let stopped = false;
    let pending = false;
    setPollFailed(false);
    setNowTick(Date.now());
    const stop = () => {
      stopped = true;
      window.clearInterval(tickTimer);
      window.clearInterval(pollTimer);
    };
    const tickTimer = window.setInterval(() => {
      if (!isCurrent()) return;
      const now = Date.now();
      setNowTick(now);
      if (now >= expiresAt) {
        stop();
        finishPairing("expired");
      }
    }, 1000);
    const pollTimer = window.setInterval(async () => {
      if (pending || stopped || !isCurrent() || Date.now() >= expiresAt) return;
      pending = true;
      try {
        const result = await tauri.publicSharePollPairing(pairingId, sourceId);
        if (stopped || !isCurrent() || result.pairingId !== pairingId) return;
        setPollFailed(false);
        if (result.state !== "pending") {
          stop();
          finishPairing(result.state);
        }
      } catch (error) {
        if (stopped || !isCurrent()) return;
        if (errorCode(error) === "PUBLIC_SHARE_PAIRING_CHANGED") {
          stop();
          void fetchOverview();
        } else setPollFailed(true);
      } finally {
        pending = false;
      }
    }, PAIRING_POLL_MS);
    return stop;
  }, [pairingId, expiresAt, sourceId, isCurrent, fetchOverview, startPairingBusy]);

  const readOnly = overview?.status !== "ready";
  const requests = overview?.pendingPairings;
  useEffect(() => {
    if (!requests?.length || readOnly) return;
    const expiry = Math.min(...requests.map(item => item.expiresAt));
    const timer = window.setTimeout(
      () => {
        if (!isCurrent()) return;
        const now = Date.now();
        setOverview(prev =>
          prev
            ? {
                ...prev,
                pendingPairings: prev.pendingPairings.filter(item => item.expiresAt > now),
              }
            : null
        );
        setActivePairing(prev => (prev && prev.expiresAt > now ? prev : null));
      },
      Math.max(0, expiry - Date.now())
    );
    return () => window.clearTimeout(timer);
  }, [requests, readOnly, isCurrent]);

  const deviceKey = [
    "public-share",
    database,
    version,
    "devices",
    sourceId,
    overview?.spaceId,
  ] as const;
  const spaceId = overview?.spaceId;
  const devicesQuery = useQuery({
    queryKey: deviceKey,
    enabled: devicesOpen && !readOnly,
    staleTime: 0,
    retry: false,
    networkMode: "always",
    queryFn:
      sourceId && spaceId ? () => tauri.publicShareListDevices({ sourceId, spaceId }) : skipToken,
  });

  useEffect(() => {
    if (readOnly) {
      setDevicesOpen(false);
      setRevokeTarget(null);
      setCancelTarget(null);
      setActivePairing(null);
    }
  }, [readOnly]);
  useEffect(() => {
    if (!devicesOpen || !devicesQuery.isError) return;
    const code = errorCode(devicesQuery.error);
    if (code === "GRANT_REVOKED" || code === "NOT_FOUND" || code === "NETWORK") {
      setDevicesOpen(false);
      void fetchOverview();
    }
  }, [devicesOpen, devicesQuery.error, devicesQuery.isError, fetchOverview]);
  const showFailure = (error: unknown, fallback: string) => {
    if (!isCurrent()) return;
    const code = errorCode(error);
    toast.error(
      code === "GRANT_REVOKED"
        ? t("empty.revokedTitle")
        : code === "NETWORK"
          ? t("offline.empty")
          : code === "NOT_FOUND"
            ? t("error.missing")
            : code === "RATE_LIMITED"
              ? t("error.limit")
              : fallback
    );
    void fetchOverview();
  };
  const copyLink = async (url: string) => {
    try {
      await copyText(url);
      if (isCurrent()) toast.success(t("row.copied"));
    } catch {
      if (isCurrent()) toast.error(t("row.copyFailed"));
    }
  };
  const shares = overview?.shares ?? EMPTY_SHARES;

  const counts = useMemo(() => {
    const result = { all: shares.length, public: 0, disabled: 0, cancelled: 0 };
    for (const share of shares) {
      result[deriveShareStatus(share)] += 1;
    }
    return result;
  }, [shares]);

  const filteredShares = useMemo(() => {
    const keyword = queryText.trim().toLowerCase();
    return shares.filter(share => {
      if (statusFilter !== "all" && deriveShareStatus(share) !== statusFilter) return false;
      if (keyword && !share.title.toLowerCase().includes(keyword)) return false;
      return true;
    });
  }, [queryText, shares, statusFilter]);

  const handleDecidePairing = async (approve: boolean) => {
    if (!isCurrent() || readOnly || pairingBusy || !activePairing || !overview?.spaceId) return;
    if (activePairing.expiresAt <= Date.now()) {
      setActivePairing(null);
      toast.warning(t("empty.pairingExpired"));
      return;
    }
    setPairingBusy(approve ? "approve" : "reject");
    try {
      await tauri.publicShareDecidePairing({
        sourceId: overview.sourceId,
        spaceId: overview.spaceId,
        pairingId: activePairing.pairingId,
        approve,
        code: activePairing.code,
      });
      if (!isCurrent()) return;
      toast({
        type: "success",
        text: t(approve ? "pairing.approved" : "pairing.rejected", {
          device: activePairing.deviceName,
        }),
      });
      setActivePairing(null);
      setOverview(prev =>
        prev
          ? {
              ...prev,
              pendingPairings: prev.pendingPairings.filter(
                item => item.pairingId !== activePairing.pairingId
              ),
            }
          : null
      );
      syncContent();
      void fetchOverview();
    } catch (error) {
      if (isCurrent() && errorCode(error) === "NOT_FOUND") setActivePairing(null);
      showFailure(error, t("pairing.decideFailed"));
    } finally {
      if (isCurrent()) setPairingBusy(null);
    }
  };

  const handleRevokeDevice = async () => {
    if (!isCurrent() || readOnly || revokeBusy || !revokeTarget || !overview?.spaceId) return;
    setRevokeBusy(true);
    try {
      const devices = await tauri.publicShareRevokeDevice({
        sourceId: overview.sourceId,
        spaceId: overview.spaceId,
        deviceId: revokeTarget.deviceId,
      });
      if (!isCurrent()) return;
      void queryClient.cancelQueries({ queryKey: deviceKey });
      queryClient.setQueryData(deviceKey, devices);
      setOverview(prev => (prev ? { ...prev, deviceCount: devices.length } : null));
      toast({ type: "success", text: t("devices.revoked") });
      setRevokeTarget(null);
      void fetchOverview();
    } catch (error) {
      if (isCurrent() && errorCode(error) === "NOT_FOUND") {
        setRevokeTarget(null);
        void devicesQuery.refetch();
      }
      showFailure(error, t("devices.revokeFailed"));
    } finally {
      if (isCurrent()) setRevokeBusy(false);
    }
  };

  const handleCancelShare = async () => {
    if (!isCurrent() || readOnly || cancelBusy || !cancelTarget || !overview) return;
    setCancelBusy(true);
    try {
      const cancelled = await tauri.publicShareCancel({
        sourceId: overview.sourceId,
        shareId: cancelTarget.shareId,
        observedRevision: cancelTarget.revision,
      });
      if (!isCurrent()) return;
      setOverview(prev =>
        prev
          ? {
              ...prev,
              usage: cancelled.usage,
              shares: prev.shares.map(item =>
                item.shareId === cancelled.shareId ? { ...item, authorState: "cancelled" } : item
              ),
            }
          : null
      );
      toast({ type: "success", text: t("cancel.success") });
      setCancelTarget(null);
      syncContent();
      void fetchOverview();
    } catch (error) {
      if (isCurrent() && errorCode(error) === "NOT_FOUND") setCancelTarget(null);
      showFailure(error, t("cancel.failed"));
    } finally {
      if (isCurrent()) setCancelBusy(false);
    }
  };

  const handleStartPairing = async () => {
    if (
      !isCurrent() ||
      !overview?.sourceId ||
      !["revoked", "needs-pairing"].includes(overview.status) ||
      startPairingBusy
    )
      return;
    setStartPairingBusy(true);
    try {
      await tauri.publicShareStartPairing(overview.sourceId);
      void fetchOverview();
    } catch (error) {
      showFailure(error, t("empty.startFailed"));
    } finally {
      if (isCurrent()) setStartPairingBusy(false);
    }
  };

  const handleCancelOutgoingPairing = async () => {
    if (!isCurrent() || startPairingBusy || !outgoingPairing || !overview?.sourceId) return;
    setStartPairingBusy(true);
    try {
      await tauri.publicShareCancelPairing(outgoingPairing.pairingId, overview.sourceId);
      await fetchOverview();
    } catch (error) {
      showFailure(error, t("empty.cancelFailed"));
    } finally {
      if (isCurrent()) setStartPairingBusy(false);
    }
  };

  const handleOpenLocal = (share: PublicShareManageItem) => {
    if (!isCurrent()) return;
    if (!share.localId) {
      toast({ type: "info", text: t("menu.openLocalMissing") });
      return;
    }
    if (share.source.kind === "card") {
      navigator.push("contentDetail", { cardId: share.localId });
    } else if (share.source.kind === "article") {
      navigator.push("articleEditor", { articleId: share.localId });
    } else if (share.source.kind === "project-item") {
      navigator.push("projectDocEditor", { itemId: share.localId });
    }
  };

  const usage = overview?.usage ?? null;
  const quotaBytes = usage?.quotaBytes || DEFAULT_QUOTA_BYTES;
  const usedBytes = usage?.usedBytes ?? 0;
  const pct = Math.min(100, Math.round((usedBytes / quotaBytes) * 100));
  const barColor = usage?.overQuota ? "bg-danger" : pct >= 85 ? "bg-warn" : "bg-accent";

  const showManageBody =
    overview &&
    (overview.status === "ready" ||
      ((overview.status === "offline" || overview.status === "error") &&
        (overview.usage !== null || overview.shares.length > 0)));

  return (
    <div className="mobile-kb-screen bg-page fixed inset-0 z-50 flex flex-col">
      <PageHeader
        title={t("title")}
        onBack={() => navigator.goBack("ui")}
        actions={
          <PageHeaderButton
            icon={<RefreshCw size={17} className={refreshing ? "animate-spin" : undefined} />}
            aria-label={t("refresh")}
            disabled={refreshing}
            onClick={() => void fetchOverview()}
          />
        }
      />

      <div className="mobile-page-scroll flex-1 overflow-y-auto px-4 pb-[calc(36px+var(--mobile-safe-bottom))]">
        <div className="mx-auto w-full max-w-[790px] pt-2">
          {loading && !overview ? (
            <div className="flex items-center justify-center py-20">
              <Loader2 size={22} className="text-ink-3 animate-spin" />
            </div>
          ) : !overview ||
            (!showManageBody && (overview.status === "error" || overview.status === "offline")) ? (
            <div
              role="alert"
              className="bg-surface rounded-card shadow-card text-ink-2 mx-auto mt-4 max-w-[480px] p-6 text-center text-[13px]"
            >
              {t(overview?.status === "offline" ? "offline.empty" : "error.empty")}
            </div>
          ) : !showManageBody ? (
            <EmptySpaceState
              overview={overview}
              pollFailed={pollFailed}
              nowTick={nowTick}
              startPairingBusy={startPairingBusy}
              onStartPairing={() => void handleStartPairing()}
              onCancelPairing={() => void handleCancelOutgoingPairing()}
            />
          ) : (
            <>
              {readOnly ? (
                <div className="bg-warn-soft text-warn mb-3 flex items-center gap-2 rounded-[15px] px-3.5 py-2.5 text-[12px] font-semibold">
                  <WifiOff size={15} className="shrink-0" aria-hidden />
                  <span>
                    {t(overview.status === "offline" ? "offline.banner" : "error.banner")}
                  </span>
                </div>
              ) : null}

              <div
                className={
                  overview.pendingPairings.length && !readOnly
                    ? "wide:grid-cols-2 mb-3.5 grid items-start gap-3"
                    : "mb-3.5"
                }
              >
                {!readOnly && overview.pendingPairings.length > 0 ? (
                  <div className="min-w-0 space-y-3">
                    {overview.pendingPairings.map(req => (
                      <button
                        key={req.pairingId}
                        type="button"
                        onClick={() => setActivePairing(req)}
                        className="bg-surface border-warn/45 shadow-card hover:bg-surface-hover active:bg-press flex w-full items-center gap-3 rounded-[18px] border px-3.5 py-2.5 text-left transition-colors"
                      >
                        <span className="bg-warn-soft text-warn grid h-[34px] w-[34px] shrink-0 place-items-center rounded-[11px]">
                          <KeyRound size={16} strokeWidth={2} aria-hidden />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="text-ink-1 block truncate text-[13.5px] font-bold">
                            {t("pairing.bannerTitle", { device: req.deviceName })}
                          </span>
                          <span className="text-ink-2 mt-0.5 flex items-center gap-1.5 text-[12px]">
                            <span>{t("pairing.bannerCode")}</span>
                            <span className="text-ink-1 font-mono font-extrabold tracking-wider tabular-nums">
                              {req.code.slice(0, 3)} {req.code.slice(3)}
                            </span>
                            <span className="text-ink-3">
                              · {formatRelative(req.createdAt, locale, t("relative.justNow"))}
                            </span>
                          </span>
                        </span>
                        <span className="text-accent-text inline-flex shrink-0 items-center gap-0.5 text-[12px] font-bold">
                          <span>{t("pairing.bannerAction")}</span>
                          <ChevronRight size={14} strokeWidth={2.2} aria-hidden />
                        </span>
                      </button>
                    ))}
                  </div>
                ) : null}

                {usage ? (
                  <section
                    className="bg-surface rounded-card shadow-card overflow-hidden"
                    aria-label={t("quota.title")}
                  >
                    <div className="px-4 pt-3.5 pb-3">
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="text-ink-1 text-[13.5px] font-bold">
                          {t("quota.title")}
                        </span>
                        <span className="text-ink-2 text-[13px] font-bold tabular-nums">
                          {formatShareBytes(usedBytes)} / {formatShareBytes(quotaBytes)}
                        </span>
                      </div>
                      <div className="bg-track my-2.5 h-1.5 overflow-hidden rounded-full">
                        <div
                          className={`h-full rounded-full transition-all ${barColor}`}
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                      <div className="text-ink-3 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11.5px] tabular-nums">
                        <span>
                          {t("quota.snapshots", {
                            size: formatShareBytes(usage.breakdown.snapshots),
                          })}
                        </span>
                        <span>·</span>
                        <span>
                          {t("quota.images", { size: formatShareBytes(usage.breakdown.images) })}
                        </span>
                        <span>·</span>
                        <span>
                          {t("quota.plugins", {
                            size: formatShareBytes(usage.breakdown.customPlugins),
                          })}
                        </span>
                      </div>
                    </div>

                    <button
                      type="button"
                      disabled={readOnly}
                      onClick={() => setDevicesOpen(true)}
                      className="border-line-2 hover:bg-hover active:bg-press flex w-full items-center justify-between border-t px-4 py-2.5 text-left transition-colors"
                    >
                      <span className="text-ink-2 text-[13px] font-semibold">
                        {t("quota.devices")}
                      </span>
                      <span className="text-ink-3 inline-flex items-center gap-1 text-[12.5px] font-semibold tabular-nums">
                        <span>
                          {overview.deviceCount != null
                            ? t("quota.deviceCount", { count: overview.deviceCount })
                            : t("quota.viewDevices")}
                        </span>
                        <ChevronRight size={14} strokeWidth={2} aria-hidden />
                      </span>
                    </button>
                  </section>
                ) : null}
              </div>

              {/* 搜索与状态筛选 */}
              <div className="bg-surface border-line-1 mb-2.5 flex h-[38px] items-center gap-2 rounded-[13px] border px-3">
                <Search size={15} className="text-ink-3 shrink-0" aria-hidden />
                <input
                  type="text"
                  value={queryText}
                  onChange={e => setQueryText(e.target.value)}
                  placeholder={t("search.placeholder")}
                  className="text-ink-1 placeholder:text-ink-3 min-w-0 flex-1 bg-transparent text-[13px] outline-none"
                />
              </div>

              <div className="scrollbar-hide mb-3 flex gap-1.5 overflow-x-auto pb-0.5">
                {(["all", "public", "disabled", "cancelled"] as const).map(key => {
                  const active = statusFilter === key;
                  return (
                    <button
                      key={key}
                      type="button"
                      onClick={() => setStatusFilter(key)}
                      className={`shadow-card inline-flex h-[31px] flex-none items-center gap-1.5 rounded-full px-3 text-[12.5px] font-semibold transition-colors ${
                        active ? "bg-accent-soft text-accent-text" : "bg-surface text-ink-2"
                      }`}
                    >
                      <span>{t(`filter.${key}`)}</span>
                      <span className="text-[11px] tabular-nums opacity-75">{counts[key]}</span>
                    </button>
                  );
                })}
              </div>

              {/* 分享列表（平板自动双列） */}
              {filteredShares.length === 0 ? (
                <div className="bg-surface rounded-card shadow-card text-ink-3 px-4 py-8 text-center text-[13px]">
                  {t("row.empty")}
                </div>
              ) : (
                <div className="medium:grid-cols-2 grid grid-cols-1 gap-2.5">
                  {filteredShares.map(share => {
                    const status = deriveShareStatus(share);
                    const iconMeta =
                      share.source.kind === "card"
                        ? { Icon: Layers, cls: "bg-tag-2-soft text-tag-2" }
                        : share.source.kind === "project-item"
                          ? { Icon: FolderOpen, cls: "bg-tag-3-soft text-tag-3" }
                          : { Icon: FileText, cls: "bg-accent-soft text-accent-text" };
                    const statusCls =
                      status === "public"
                        ? "bg-ok-soft text-ok"
                        : status === "disabled"
                          ? "bg-warn-soft text-warn"
                          : "bg-hover text-ink-3";

                    return (
                      <div
                        key={share.shareId}
                        className="bg-surface shadow-card flex items-center gap-3 rounded-[18px] p-3"
                      >
                        <span
                          className={`grid h-9 w-9 shrink-0 place-items-center rounded-[11px] ${iconMeta.cls}`}
                        >
                          <iconMeta.Icon size={17} strokeWidth={1.9} aria-hidden />
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="text-ink-1 min-w-0 truncate text-[14px] font-bold">
                              {share.title}
                            </span>
                            <span
                              className={`shrink-0 rounded-full px-2 py-0.5 text-[10.5px] font-bold ${statusCls}`}
                            >
                              {t(`status.${status}`)}
                            </span>
                          </div>
                          <div className="text-ink-3 mt-1 truncate text-[11.5px] tabular-nums">
                            v{share.revision} · {formatShareBytes(share.exclusiveBytes)} ·{" "}
                            {share.publishedByDevice.name} ·{" "}
                            {formatRelative(share.publishedAt, locale, t("relative.justNow"))}
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-0.5">
                          {status === "public" ? (
                            <button
                              type="button"
                              aria-label={t("row.copyLink")}
                              onClick={() => {
                                void copyLink(share.url);
                              }}
                              className="text-ink-2 active:bg-hover grid h-8 w-8 place-items-center rounded-[10px]"
                            >
                              <Copy size={15.5} />
                            </button>
                          ) : null}
                          <button
                            type="button"
                            aria-label={t("row.more")}
                            onClick={() => setMenuShare(share)}
                            className="text-ink-2 active:bg-hover grid h-8 w-8 place-items-center rounded-[10px]"
                          >
                            <Ellipsis size={16} />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {/* 配对核对审批浮层 */}
      <BottomSheet
        open={!readOnly && activePairing !== null}
        title={
          activePairing ? t("pairing.sheetTitle", { device: activePairing.deviceName }) : undefined
        }
        dismissible={!pairingBusy}
        onClose={() => setActivePairing(null)}
      >
        {activePairing ? (
          <div className="space-y-3.5 pb-1">
            <p className="text-ink-3 -mt-1 text-center text-[12px]">
              {t("pairing.sheetSubtitle", {
                time: formatRelative(activePairing.createdAt, locale, t("relative.justNow")),
              })}
            </p>
            <div className="bg-surface border-line-1 flex items-center justify-between rounded-[14px] border px-3.5 py-3">
              <span className="text-ink-2 text-[12px] font-semibold">{t("pairing.codeLabel")}</span>
              <span className="text-ink-1 font-mono text-[21px] font-extrabold tracking-[0.16em] tabular-nums">
                {activePairing.code.slice(0, 3)} {activePairing.code.slice(3)}
              </span>
            </div>
            <p className="text-ink-3 px-0.5 text-[12.5px] leading-relaxed">
              {t("pairing.sheetHint", { device: activePairing.deviceName })}
            </p>
            <div className="grid grid-cols-[1fr_1.35fr] gap-2.5 pt-1">
              <button
                type="button"
                disabled={Boolean(pairingBusy) || Boolean(readOnly)}
                onClick={() => void handleDecidePairing(false)}
                className="bg-surface border-line-1 text-ink-1 active:bg-hover flex h-11 items-center justify-center rounded-[14px] border text-[14px] font-bold disabled:opacity-45"
              >
                {pairingBusy === "reject" ? (
                  <Loader2 size={16} className="animate-spin" />
                ) : (
                  t("pairing.reject")
                )}
              </button>
              <button
                type="button"
                disabled={Boolean(pairingBusy) || Boolean(readOnly)}
                onClick={() => void handleDecidePairing(true)}
                className="bg-accent text-ink-inverse active:bg-accent-hover shadow-lift flex h-11 items-center justify-center rounded-[14px] text-[14px] font-bold disabled:opacity-45"
              >
                {pairingBusy === "approve" ? (
                  <Loader2 size={16} className="animate-spin" />
                ) : (
                  t("pairing.approve")
                )}
              </button>
            </div>
          </div>
        ) : null}
      </BottomSheet>

      {/* 已授权设备列表浮层 */}
      <BottomSheet
        open={!readOnly && devicesOpen}
        title={t("devices.title", {
          count: (devicesQuery.data?.length ?? overview?.deviceCount ?? 0).toLocaleString(locale),
        })}
        onClose={() => setDevicesOpen(false)}
      >
        <div className="space-y-3.5 pb-1">
          {devicesQuery.isPending ? (
            <div className="flex justify-center py-8">
              <Loader2 size={20} className="text-ink-3 animate-spin" />
            </div>
          ) : devicesQuery.isError ? (
            <p className="text-danger py-4 text-center text-[13px]">{t("devices.loadFailed")}</p>
          ) : (
            <div className="bg-surface border-line-1 divide-line-2 divide-y overflow-hidden rounded-[15px] border">
              {[...(devicesQuery.data ?? [])]
                .sort((a, b) => Number(b.current) - Number(a.current))
                .map(device => {
                  const isPhone = /ios|iphone|android/i.test(device.name);
                  return (
                    <div key={device.deviceId} className="flex items-center gap-3 px-3.5 py-3">
                      <span className="bg-hover text-ink-2 grid h-9 w-9 shrink-0 place-items-center rounded-[11px]">
                        {isPhone ? <Smartphone size={17} /> : <Laptop size={17} />}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="text-ink-1 truncate text-[14px] font-bold">
                            {device.name}
                          </span>
                          {device.current ? (
                            <span className="bg-accent-soft text-accent-text shrink-0 rounded-full px-2 py-0.5 text-[10.5px] font-bold">
                              {t("devices.thisDevice")}
                            </span>
                          ) : null}
                        </div>
                        <div className="text-ink-3 mt-0.5 text-[11.5px] tabular-nums">
                          {device.current || !device.lastUsedAt
                            ? t("devices.granted", { date: formatDate(device.grantedAt, locale) })
                            : t("devices.lastUsed", {
                                date: formatDate(device.lastUsedAt, locale),
                              })}
                        </div>
                      </div>
                      {!device.current ? (
                        <button
                          type="button"
                          disabled={Boolean(readOnly)}
                          onClick={() => setRevokeTarget(device)}
                          className="bg-danger-soft text-danger h-8 shrink-0 rounded-[10px] px-3 text-[12px] font-bold disabled:opacity-45"
                        >
                          {t("devices.revoke")}
                        </button>
                      ) : null}
                    </div>
                  );
                })}
            </div>
          )}
          <p className="text-ink-3 px-0.5 text-[12px] leading-relaxed">{t("devices.hint")}</p>
          <button
            type="button"
            onClick={() => setDevicesOpen(false)}
            className="bg-surface border-line-1 text-ink-1 active:bg-hover flex h-11 w-full items-center justify-center rounded-[14px] border text-[14px] font-bold"
          >
            {t("devices.done")}
          </button>
        </div>
      </BottomSheet>

      {/* 单篇分享操作 ActionSheet */}
      <ActionSheet
        open={menuShare !== null}
        kind={menuShare ? t("menu.kind", { rev: menuShare.revision }) : undefined}
        title={menuShare?.title}
        subtitle={menuShare?.url}
        onClose={() => setMenuShare(null)}
        items={
          menuShare
            ? [
                ...(deriveShareStatus(menuShare) === "public"
                  ? [
                      {
                        key: "copy",
                        label: t("menu.copy"),
                        desc: t("menu.copyDesc"),
                        icon: <Copy size={17} />,
                        tone: "sky" as const,
                        onClick: () => {
                          void copyLink(menuShare.url);
                        },
                      },
                      {
                        key: "browser",
                        label: t("menu.openBrowser"),
                        icon: <ExternalLink size={17} />,
                        tone: "sage" as const,
                        onClick: () => {
                          void openUrl(menuShare.url).catch(() => {
                            if (isCurrent()) toast.error(t("menu.openFailed"));
                          });
                        },
                      },
                    ]
                  : []),
                {
                  key: "local",
                  label: t("menu.openLocal"),
                  icon: <FileText size={17} />,
                  tone: "lilac",
                  onClick: () => handleOpenLocal(menuShare),
                },
                ...(deriveShareStatus(menuShare) === "public" && !readOnly
                  ? [
                      {
                        key: "cancel",
                        label: t("menu.cancel"),
                        desc: t("menu.cancelDesc"),
                        icon: <Trash2 size={17} />,
                        danger: true,
                        onClick: () => setCancelTarget(menuShare),
                      },
                    ]
                  : []),
              ]
            : []
        }
      />

      <MobileConfirmDialog
        open={!readOnly && cancelTarget !== null}
        title={t("cancel.title")}
        description={cancelTarget ? t("cancel.desc", { title: cancelTarget.title }) : undefined}
        cancelText={t("cancel.wait")}
        confirmText={t("cancel.confirm")}
        danger
        loading={cancelBusy}
        onCancel={() => {
          if (!cancelBusy) setCancelTarget(null);
        }}
        onConfirm={handleCancelShare}
      />

      <MobileConfirmDialog
        open={!readOnly && revokeTarget !== null}
        title={revokeTarget ? t("devices.revokeTitle", { name: revokeTarget.name }) : ""}
        description={t("devices.revokeDesc")}
        cancelText={t("cancel.wait")}
        confirmText={t("devices.revokeConfirm")}
        danger
        loading={revokeBusy}
        onCancel={() => {
          if (!revokeBusy) setRevokeTarget(null);
        }}
        onConfirm={handleRevokeDevice}
      />
    </div>
  );
}

function EmptySpaceState({
  overview,
  nowTick,
  pollFailed,
  startPairingBusy,
  onStartPairing,
  onCancelPairing,
}: {
  overview: PublicShareOverviewResponse;
  pollFailed: boolean;
  nowTick: number;
  startPairingBusy: boolean;
  onStartPairing: () => void;
  onCancelPairing: () => void;
}) {
  const { t } = usePublicShareManageI18n();
  const status = overview.status;

  if (status === "pairing" && overview?.pairing) {
    const code = overview.pairing.code;
    return (
      <div className="bg-surface rounded-card shadow-card mx-auto mt-4 max-w-[480px] p-5 text-center">
        <span className="bg-warn-soft text-warn mx-auto mb-3 grid h-11 w-11 place-items-center rounded-2xl">
          <KeyRound size={20} />
        </span>
        <h2 className="text-ink-1 text-[16px] font-bold">{t("empty.pairingTitle")}</h2>
        <p className="text-ink-3 mt-1.5 text-[13px] leading-relaxed">{t("empty.pairingDesc")}</p>
        <div className="bg-surface border-line-1 my-4 rounded-[14px] border px-4 py-3 font-mono text-[24px] font-extrabold tracking-[0.2em] tabular-nums">
          {code.slice(0, 3)} {code.slice(3)}
        </div>
        <p className="text-ink-3 mb-4 text-[12px] tabular-nums">
          {t("empty.pairingExpires", {
            countdown: formatPairingCountdown(overview.pairing.expiresAt, nowTick),
          })}
        </p>
        {pollFailed ? (
          <p role="alert" className="text-warn mb-3 text-[12px]">
            {t("empty.pollFailed")}
          </p>
        ) : null}
        <button
          type="button"
          disabled={startPairingBusy}
          onClick={onCancelPairing}
          className="bg-surface border-line-1 text-ink-2 active:bg-hover h-10 w-full rounded-[13px] border text-[13.5px] font-bold"
        >
          {t("empty.cancelPairing")}
        </button>
      </div>
    );
  }

  if (status === "needs-pairing" || status === "revoked") {
    return (
      <div className="bg-surface rounded-card shadow-card mx-auto mt-4 max-w-[480px] p-5 text-center">
        <span className="bg-warn-soft text-warn mx-auto mb-3 grid h-11 w-11 place-items-center rounded-2xl">
          <KeyRound size={20} />
        </span>
        <h2 className="text-ink-1 text-[16px] font-bold">
          {t(status === "revoked" ? "empty.revokedTitle" : "empty.needsPairingTitle")}
        </h2>
        <p className="text-ink-3 mt-1.5 mb-5 text-[13px] leading-relaxed">
          {t(status === "revoked" ? "empty.revokedDesc" : "empty.needsPairingDesc")}
        </p>
        <button
          type="button"
          disabled={startPairingBusy}
          onClick={onStartPairing}
          className="bg-accent text-ink-inverse active:bg-accent-hover shadow-lift flex h-11 w-full items-center justify-center rounded-[14px] text-[14px] font-bold disabled:opacity-45"
        >
          {startPairingBusy ? (
            <Loader2 size={17} className="animate-spin" />
          ) : (
            t("empty.startPairing")
          )}
        </button>
      </div>
    );
  }

  return (
    <div className="bg-surface rounded-card shadow-card mx-auto mt-4 max-w-[480px] p-6 text-center">
      <span className="bg-tag-4-soft text-tag-4 mx-auto mb-3 grid h-11 w-11 place-items-center rounded-2xl">
        <Globe size={20} />
      </span>
      <h2 className="text-ink-1 text-[16px] font-bold">{t("empty.unlinkedTitle")}</h2>
      <p className="text-ink-3 mt-2 text-[13px] leading-relaxed">{t("empty.unlinkedDesc")}</p>
    </div>
  );
}

// 分享面板内的「公开网页快照（share.taunote.app）」分区：
// 支持首次发布、更新快照、取消公开、6 位设备配对码轮询、配额展示与异常恢复。

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  AlertTriangle,
  Check,
  Copy,
  ExternalLink,
  Globe,
  KeyRound,
  Loader2,
  RefreshCw,
  Trash2,
  WifiOff,
} from "lucide-react";
import { toast } from "../../components/toast";
import * as tauri from "../../services/tauri";
import type { PublicShareStateResponse } from "../../services/tauri";
import { useContentExportI18n } from "./i18n";
import {
  buildPublicShareEditorContext,
  formatPairingCountdown,
  formatShareBytes,
  invalidatePublicShare,
  usePublicShareLibraryScope,
  type PublicShareTargetRef,
} from "./publicShare";

const DEFAULT_QUOTA_BYTES = 10_000_000;
const PAIRING_POLL_INTERVAL_MS = 3000;

export function PublicShareLiveBadge(props: {
  revision: number;
  modified?: boolean;
  onClick: () => void;
}) {
  const { t } = useContentExportI18n();
  return (
    <button
      type="button"
      onClick={props.onClick}
      className="bg-ok-soft text-ok inline-flex items-center gap-1.5 rounded-full px-2.5 py-[4px] text-[11.5px] font-bold transition-transform active:scale-95"
    >
      <Globe size={12} strokeWidth={2.3} aria-hidden />
      <span>
        {t(props.modified ? "badge.liveModified" : "badge.live", { rev: props.revision })}
      </span>
    </button>
  );
}

type PublicShareSectionProps = {
  open: boolean;
  target: PublicShareTargetRef;
};

export function PublicShareSection({ open, target }: PublicShareSectionProps) {
  const scope = usePublicShareLibraryScope();
  if (scope.active) return null;
  return (
    <PublicShareContent
      key={`${scope.database}:${scope.version}:${target.kind}:${target.id}`}
      open={open}
      target={target}
    />
  );
}

function PublicShareContent({ open, target }: PublicShareSectionProps) {
  const { t } = useContentExportI18n();
  const [state, setState] = useState<PublicShareStateResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [uploadPlugins, setUploadPlugins] = useState<string[]>([]);
  const [unresolvedPluginIds, setUnresolvedPluginIds] = useState<string[] | null>(null);
  const [copiedLink, setCopiedLink] = useState(false);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const loadRevision = useRef(0);

  useEffect(
    () => () => {
      loadRevision.current += 1;
    },
    []
  );

  const loadState = useCallback(
    async (refresh = false, selectedPlugins = uploadPlugins) => {
      const revision = ++loadRevision.current;
      setLoading(true);
      try {
        const next = await tauri.publicShareGetState({
          kind: target.kind,
          id: target.id,
          refresh,
          editorContext: buildPublicShareEditorContext(),
          uploadPlugins: selectedPlugins,
        });
        if (revision === loadRevision.current) setState(next);
      } catch (error) {
        if (revision !== loadRevision.current) return;
        const message = error instanceof Error ? error.message : String(error ?? "");
        setState(prev =>
          prev
            ? {
                ...prev,
                status: "error",
                error: { status: 0, code: "LOCAL", message, network: false },
              }
            : null
        );
      } finally {
        if (revision === loadRevision.current) setLoading(false);
      }
    },
    [target.id, target.kind, uploadPlugins]
  );

  useEffect(() => {
    if (!open) {
      loadRevision.current += 1;
      setConfirmCancel(false);
      setUnresolvedPluginIds(null);
      setCopiedLink(false);
      return;
    }
    void loadState(true);
  }, [open, loadState]);

  const pairing = state?.status === "pairing" ? state.pairing : null;
  const pairingSourceId = state?.sourceId;

  // 配对中：每秒更新倒计时，每 3 秒轮询桌面端批准结果
  useEffect(() => {
    if (!open || !pairing || !pairingSourceId) return;
    setNowTick(Date.now());
    const tickTimer = window.setInterval(() => setNowTick(Date.now()), 1000);
    let stopped = false;

    const poll = async () => {
      try {
        const result = await tauri.publicSharePollPairing(pairing.pairingId, pairingSourceId);
        if (stopped) return;
        if (result.state === "approved") {
          toast.success(t("public.pairingApproved"));
          invalidatePublicShare(target);
          await loadState(true);
        } else if (result.state === "rejected") {
          toast.warning(t("public.pairingRejected"));
          await loadState(true);
        } else if (result.state === "expired") {
          toast.warning(t("public.pairingExpired"));
          await loadState(true);
        }
      } catch {
        // 轮询网络波动时静默等待下一次
      }
    };

    const pollTimer = window.setInterval(() => void poll(), PAIRING_POLL_INTERVAL_MS);
    return () => {
      stopped = true;
      window.clearInterval(tickTimer);
      window.clearInterval(pollTimer);
    };
  }, [open, pairing, pairingSourceId, loadState, t, target]);

  const usage = state?.usage;
  const quotaBytes = usage?.quotaBytes ?? DEFAULT_QUOTA_BYTES;
  const usedBytes = usage?.usedBytes ?? 0;
  const quotaRatio = Math.min(1, quotaBytes > 0 ? usedBytes / quotaBytes : 0);
  const quotaToneClass =
    usage?.overQuota || quotaRatio >= 0.9
      ? "bg-danger"
      : quotaRatio >= 0.75
        ? "bg-warn"
        : "bg-accent";

  const existing = state?.existing ?? null;
  const isLive = Boolean(existing && state?.status !== "pairing");
  const customPlugins = useMemo(
    () => (state?.preview.plugins ?? []).filter(plugin => plugin.source === "custom"),
    [state?.preview.plugins]
  );

  const handleToggleCustomPlugin = (pluginId: string) => {
    const next = uploadPlugins.includes(pluginId)
      ? uploadPlugins.filter(id => id !== pluginId)
      : [...uploadPlugins, pluginId];
    setUploadPlugins(next);
    void loadState(false, next);
  };

  const handleStartPairing = async () => {
    if (busyAction) return;
    setBusyAction("pairing");
    try {
      if (!state) return;
      const created = await tauri.publicShareStartPairing(state.sourceId);
      setState(prev =>
        prev ? { ...prev, status: "pairing", pairing: created, error: null } : prev
      );
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error ?? ""));
    } finally {
      setBusyAction(null);
    }
  };

  const handleCancelPairing = async () => {
    if (busyAction) return;
    setBusyAction("cancel-pairing");
    try {
      if (!state?.pairing) return;
      await tauri.publicShareCancelPairing(state.pairing.pairingId, state.sourceId);
      await loadState(true);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setBusyAction(null);
    }
  };

  const handlePublish = async (forceCustomIds: string[] = []) => {
    if (busyAction) return;
    setBusyAction("publish");
    setUnresolvedPluginIds(null);
    try {
      const nextUpload = Array.from(new Set([...uploadPlugins, ...forceCustomIds]));
      const result = await tauri.publicSharePublish({
        kind: target.kind,
        id: target.id,
        editorContext: buildPublicShareEditorContext(),
        uploadPlugins: nextUpload,
        forceCustom: forceCustomIds,
      });
      switch (result.status) {
        case "published":
          toast.success(
            existing ? t("public.updated", { rev: result.receipt.revision }) : t("public.published")
          );
          invalidatePublicShare(target);
          await loadState(true, nextUpload);
          break;
        case "needs-pairing":
          setState(prev => (prev ? { ...prev, status: "needs-pairing" } : prev));
          break;
        case "revoked":
          setState(prev => (prev ? { ...prev, status: "revoked" } : prev));
          break;
        case "quota":
          toast.warning(t("public.quotaError"));
          await loadState(true, nextUpload);
          break;
        case "conflict":
          toast.warning(t("public.conflictError"));
          await loadState(true, nextUpload);
          break;
        case "disabled":
          toast.warning(
            t("public.disabledBanner", {
              reason: result.reason || t("public.disabledDefaultReason"),
            })
          );
          await loadState(true, nextUpload);
          break;
        case "banned":
          toast.error(t("public.bannedError"));
          break;
        case "plugins-unresolved":
          setUnresolvedPluginIds(result.unresolvedPlugins.map(item => item.id));
          break;
        case "unknown":
          toast.warning(t("public.pendingOpHint"));
          await loadState(false, nextUpload);
          break;
        case "error":
          toast.error(result.error.message || t("feedback.shareFailed"));
          await loadState(false, nextUpload);
          break;
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error ?? ""));
    } finally {
      setBusyAction(null);
    }
  };

  const handleCheckOperation = async () => {
    const operationId = state?.pendingOperationId;
    if (!operationId || !state || busyAction) return;
    setBusyAction("check-op");
    try {
      const status = await tauri.publicShareCheckOperation(operationId, state.sourceId);
      if (status.state === "committed" && status.receipt) {
        toast.success(t("public.published"));
        invalidatePublicShare(target);
        await loadState(true);
      } else if (status.state === "pending") {
        toast.info(t("public.opStillPending"));
      } else {
        toast.info(t("public.opNotCommitted"));
        await loadState(true);
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error ?? ""));
    } finally {
      setBusyAction(null);
    }
  };

  const handleCancelShare = async () => {
    if (!existing || !state || busyAction) return;
    setBusyAction("cancel-share");
    try {
      await tauri.publicShareCancel({
        shareId: existing.shareId,
        observedRevision: existing.revision,
        sourceId: state.sourceId,
      });
      setConfirmCancel(false);
      toast.success(t("public.cancelled"));
      invalidatePublicShare(target);
      await loadState(true);
    } catch {
      toast.error(t("public.cancelFailed"));
    } finally {
      setBusyAction(null);
    }
  };

  const handleCopyText = async (value: string, successMessage: string, isLink = false) => {
    try {
      await window.navigator.clipboard.writeText(value);
      if (isLink) {
        setCopiedLink(true);
        window.setTimeout(() => setCopiedLink(false), 1800);
      }
      toast.success(successMessage);
    } catch {
      toast.warning(t("feedback.copyFailed"));
    }
  };

  const handleOpenExternal = async (url: string) => {
    try {
      await openUrl(url);
    } catch {
      window.open(url, "_blank", "noopener,noreferrer");
    }
  };

  const statusPill = (() => {
    if (!state) return null;
    if (isLive && existing) {
      return (
        <span className="bg-ok-soft text-ok inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-bold">
          <span className="bg-ok h-1.5 w-1.5 rounded-full" aria-hidden />
          {t("public.statusLive", { rev: existing.revision })}
        </span>
      );
    }
    if (state.status === "pairing") {
      return (
        <span className="bg-warn-soft text-warn inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-bold">
          {t("public.statusPairing")}
        </span>
      );
    }
    if (state.status === "needs-pairing" || state.status === "revoked") {
      return (
        <span className="bg-warn-soft text-warn inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-bold">
          {t("public.statusNeedsPairing")}
        </span>
      );
    }
    if (state.status === "offline") {
      return (
        <span className="bg-hover text-ink-3 inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-bold">
          <WifiOff size={11} aria-hidden />
          {t("public.statusOffline")}
        </span>
      );
    }
    return (
      <span className="bg-hover text-ink-3 inline-flex items-center rounded-full px-2.5 py-0.5 text-[11px] font-bold">
        {t("public.statusDraft")}
      </span>
    );
  })();

  return (
    <section className="bg-page mb-4 rounded-[20px] p-3.5">
      {/* 标题行 */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="bg-accent-soft text-accent-text grid h-8 w-8 shrink-0 place-items-center rounded-[11px]">
            <Globe size={16} strokeWidth={2.2} />
          </span>
          <div className="min-w-0">
            <h3 className="text-ink-1 text-[13.5px] leading-tight font-extrabold">
              {t("public.title")}
            </h3>
            <p className="text-ink-3 text-[11px] font-medium">share.taunote.app</p>
          </div>
        </div>
        {statusPill}
      </div>

      {/* 加载首帧 */}
      {!state && loading ? (
        <div className="text-ink-3 mt-3 flex items-center gap-2 py-2 text-[12px]">
          <Loader2 size={14} className="animate-spin" />
          <span>{t("public.loading")}</span>
        </div>
      ) : null}

      {/* 空间额度条 */}
      {state &&
      state.status !== "offline" &&
      state.status !== "needs-pairing" &&
      state.status !== "pairing" &&
      state.status !== "revoked" ? (
        <div className="mt-3">
          <div className="text-ink-2 mb-1.5 flex items-center justify-between gap-2 text-[11.5px] font-semibold tabular-nums">
            <span className="whitespace-nowrap">
              {t("public.quotaLabel", {
                used: formatShareBytes(usedBytes),
                quota: formatShareBytes(quotaBytes),
              })}
            </span>
            <span className="text-ink-3 whitespace-nowrap">{Math.round(quotaRatio * 100)}%</span>
          </div>
          <div className="bg-surface h-1.5 w-full overflow-hidden rounded-full">
            <div
              className={`h-full rounded-full transition-all duration-300 ${quotaToneClass}`}
              style={{ width: `${Math.max(usedBytes > 0 ? 4 : 0, Math.round(quotaRatio * 100))}%` }}
            />
          </div>
          <p className="text-ink-3 mt-1.5 text-[11px] font-medium tabular-nums">
            {state.preview.hostedImagesCount > 0
              ? t("public.previewMetaWithImages", {
                  size: formatShareBytes(state.preview.snapshotBytes),
                  count: state.preview.hostedImagesCount,
                  imagesSize: formatShareBytes(state.preview.hostedBytes),
                })
              : t("public.previewMeta", {
                  size: formatShareBytes(state.preview.snapshotBytes),
                })}
          </p>
        </div>
      ) : null}

      {/* 待确认的断网提交操作 */}
      {state?.pendingOperationId ? (
        <div className="bg-warn-soft text-warn mt-3 flex items-center justify-between gap-2 rounded-[14px] px-3 py-2 text-[12px]">
          <span className="min-w-0 leading-snug">{t("public.pendingOpHint")}</span>
          <button
            type="button"
            disabled={busyAction !== null}
            onClick={() => void handleCheckOperation()}
            className="bg-surface text-ink-1 shrink-0 rounded-full px-2.5 py-1 text-[11.5px] font-bold"
          >
            {busyAction === "check-op" ? t("public.checkingOp") : t("public.checkOp")}
          </button>
        </div>
      ) : null}

      {/* 离线 / 错误 */}
      {state && (state.status === "offline" || state.status === "error") ? (
        <div className="bg-surface mt-3 flex items-center justify-between gap-2.5 rounded-[14px] px-3 py-2.5">
          <p className="text-ink-2 text-[12px] leading-snug">
            {state.status === "offline"
              ? t("public.offlineHint")
              : state.error?.message || t("public.offlineHint")}
          </p>
          <button
            type="button"
            disabled={loading}
            onClick={() => void loadState(true)}
            className="bg-page text-ink-1 shrink-0 rounded-full px-3 py-1.5 text-[12px] font-bold"
          >
            {t("public.retry")}
          </button>
        </div>
      ) : null}

      {/* 需要与桌面端配对 / 授权被撤销 */}
      {state && (state.status === "needs-pairing" || state.status === "revoked") ? (
        <div className="mt-3 space-y-2.5">
          <p className="text-ink-2 text-[12px] leading-relaxed">
            {t(state.status === "revoked" ? "public.revokedDesc" : "public.needsPairingDesc")}
          </p>
          <button
            type="button"
            disabled={busyAction !== null}
            onClick={() => void handleStartPairing()}
            className="bg-accent text-ink-inverse flex w-full items-center justify-center gap-2 rounded-full py-2.5 text-[13.5px] font-bold transition-transform active:scale-[0.98] disabled:opacity-60"
          >
            {busyAction === "pairing" ? (
              <Loader2 size={15} className="animate-spin" />
            ) : (
              <KeyRound size={15} strokeWidth={2.2} />
            )}
            <span>
              {busyAction === "pairing" ? t("public.pairingStarting") : t("public.startPairing")}
            </span>
          </button>
        </div>
      ) : null}

      {/* 6 位配对码轮询卡片 */}
      {state && pairing ? (
        <div className="mt-3 space-y-2.5">
          <p className="text-ink-2 text-[12px] leading-relaxed">{t("public.pairingHint")}</p>
          <div className="bg-surface border-line-2 flex flex-col items-center rounded-[16px] border py-3.5">
            <div className="text-ink-1 pl-[0.28em] font-mono text-[28px] font-extrabold tracking-[0.28em] tabular-nums">
              {pairing.code}
            </div>
            <div className="text-ink-3 mt-1.5 flex items-center gap-2 text-[11.5px] font-medium tabular-nums">
              <Loader2 size={12} className="text-accent animate-spin" />
              <span>{t("public.pairingWaiting")}</span>
              <span>·</span>
              <span>
                {t("public.pairingCountdown", {
                  time: formatPairingCountdown(pairing.expiresAt, nowTick),
                })}
              </span>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void handleCopyText(pairing.code, t("public.pairingCopied"))}
              className="bg-surface text-ink-1 flex flex-1 items-center justify-center gap-1.5 rounded-full py-2 text-[12.5px] font-bold"
            >
              <Copy size={13.5} />
              <span>{t("public.pairingCopy")}</span>
            </button>
            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() => void handleCancelPairing()}
              className="bg-surface text-ink-2 rounded-full px-4 py-2 text-[12.5px] font-bold"
            >
              {t("public.pairingCancel")}
            </button>
          </div>
        </div>
      ) : null}

      {/* 未支持的本地资源 / 快照过大 / 自定义插件提示 */}
      {state &&
      (state.status === "unlinked" || state.status === "ready") &&
      (state.preview.unsupported.length > 0 ||
        state.preview.snapshotTooLarge ||
        customPlugins.length > 0) ? (
        <div className="mt-2.5 space-y-1.5">
          {state.preview.snapshotTooLarge ? (
            <div className="bg-danger-soft text-danger flex items-start gap-1.5 rounded-[12px] px-2.5 py-2 text-[11.5px] font-medium">
              <AlertTriangle size={14} className="mt-0.5 shrink-0" />
              <span>{t("public.snapshotTooLarge")}</span>
            </div>
          ) : null}
          {state.preview.unsupported.length > 0 ? (
            <p className="text-ink-3 text-[11.5px] leading-snug">
              {t("public.unsupportedHint", { count: state.preview.unsupported.length })}
            </p>
          ) : null}
          {customPlugins.map(plugin => {
            const checked = uploadPlugins.includes(plugin.id);
            return (
              <label
                key={plugin.id}
                className="text-ink-2 flex items-center gap-2 text-[12px] font-medium"
              >
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={() => handleToggleCustomPlugin(plugin.id)}
                  className="accent-accent h-3.5 w-3.5 rounded"
                />
                <span>
                  {t("public.customPluginToggle", {
                    name: plugin.name,
                    size: formatShareBytes(plugin.size),
                  })}
                </span>
              </label>
            );
          })}
        </div>
      ) : null}

      {/* 中心插件无法核验时的降级上传提示 */}
      {unresolvedPluginIds && unresolvedPluginIds.length > 0 ? (
        <div className="bg-warn-soft text-warn mt-2.5 flex items-center justify-between gap-2 rounded-[14px] px-3 py-2 text-[12px]">
          <span className="leading-snug">{t("public.unresolvedPluginsPrompt")}</span>
          <button
            type="button"
            disabled={busyAction !== null}
            onClick={() => void handlePublish(unresolvedPluginIds)}
            className="bg-surface text-ink-1 shrink-0 rounded-full px-2.5 py-1 text-[11.5px] font-bold"
          >
            {t("public.unresolvedPluginsRetry")}
          </button>
        </div>
      ) : null}

      {/* 已公开状态卡片 */}
      {state && isLive && existing ? (
        <div className="mt-3 space-y-2.5">
          {existing.moderationState === "disabled" ? (
            <div className="bg-danger-soft text-danger rounded-[12px] px-3 py-2 text-[12px] font-medium">
              {t("public.disabledBanner", {
                reason: existing.moderationReason || t("public.disabledDefaultReason"),
              })}
            </div>
          ) : null}

          <div className="bg-surface border-line-2 flex items-center gap-2 rounded-[14px] border px-3 py-2">
            <span className="text-ink-1 min-w-0 flex-1 truncate font-mono text-[12px] font-semibold">
              {existing.url.replace(/^https?:\/\//, "")}
            </span>
            <button
              type="button"
              aria-label={t("public.openLink")}
              onClick={() => void handleOpenExternal(existing.url)}
              className="text-ink-2 active:text-ink-1 grid h-7 w-7 shrink-0 place-items-center rounded-full"
            >
              <ExternalLink size={14} />
            </button>
          </div>

          {state.preview.modified ? (
            <p className="text-accent-text text-[11.5px] font-semibold">
              {t("public.modifiedHint")}
            </p>
          ) : null}

          {confirmCancel ? (
            <div className="bg-danger-soft rounded-[14px] p-2.5">
              <p className="text-danger mb-2 text-[12px] leading-snug font-medium">
                {t("public.cancelConfirmText")}
              </p>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => void handleCancelShare()}
                  className="bg-danger text-ink-inverse flex-1 rounded-full py-1.5 text-[12px] font-bold disabled:opacity-60"
                >
                  {t("public.cancelConfirmBtn")}
                </button>
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => setConfirmCancel(false)}
                  className="bg-surface text-ink-2 rounded-full px-3.5 py-1.5 text-[12px] font-bold"
                >
                  {t("public.cancelBack")}
                </button>
              </div>
            </div>
          ) : (
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void handleCopyText(existing.url, t("public.linkCopied"), true)}
                className="bg-accent text-ink-inverse flex flex-1 items-center justify-center gap-1.5 rounded-full py-2.5 text-[13px] font-bold transition-transform active:scale-[0.98]"
              >
                {copiedLink ? <Check size={14} strokeWidth={2.4} /> : <Copy size={14} />}
                <span>{t("public.copyLink")}</span>
              </button>
              <button
                type="button"
                disabled={
                  busyAction !== null ||
                  state.preview.snapshotTooLarge ||
                  existing.moderationState === "disabled"
                }
                onClick={() => void handlePublish()}
                className="bg-surface text-ink-1 flex items-center justify-center gap-1.5 rounded-full px-3.5 py-2.5 text-[12.5px] font-bold transition-transform active:scale-[0.98] disabled:opacity-50"
              >
                {busyAction === "publish" ? (
                  <Loader2 size={13.5} className="animate-spin" />
                ) : (
                  <RefreshCw size={13.5} />
                )}
                <span>{busyAction === "publish" ? t("public.updating") : t("public.update")}</span>
              </button>
              <button
                type="button"
                aria-label={t("public.cancel")}
                disabled={busyAction !== null}
                onClick={() => setConfirmCancel(true)}
                className="bg-surface text-danger grid h-10 w-10 shrink-0 place-items-center rounded-full transition-transform active:scale-95 disabled:opacity-50"
              >
                <Trash2 size={15} />
              </button>
            </div>
          )}
        </div>
      ) : null}

      {/* 草稿态：发布公开网页 */}
      {state && !isLive && (state.status === "unlinked" || state.status === "ready") ? (
        <div className="mt-3 space-y-1.5">
          <button
            type="button"
            disabled={busyAction !== null || state.preview.snapshotTooLarge}
            onClick={() => void handlePublish()}
            className="bg-accent text-ink-inverse flex w-full items-center justify-center gap-2 rounded-full py-2.5 text-[13.5px] font-bold transition-transform active:scale-[0.98] disabled:opacity-50"
          >
            {busyAction === "publish" ? (
              <Loader2 size={15} className="animate-spin" />
            ) : (
              <Globe size={15} strokeWidth={2.2} />
            )}
            <span>{busyAction === "publish" ? t("public.publishing") : t("public.publish")}</span>
          </button>
          <p className="text-ink-3 text-center text-[11px]">{t("public.publishHint")}</p>
        </div>
      ) : null}
    </section>
  );
}

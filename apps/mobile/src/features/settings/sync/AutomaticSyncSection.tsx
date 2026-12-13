import { replicaFeedbackMessage } from "@tau/database-replication/feedback";
import type { ReplicaDiagnosticSummary } from "@tau/database-replication/diagnostics";
import { getNavigator } from "../../../router";
import { prepareSyncFeedback, hasFeedbackDraft } from "../feedback/useFeedbackDraft";
import { APP_FEEDBACK_LIMITS } from "../../../services/appFeedback";
import { ReplicaProgress } from "./ReplicaProgress";
import { toast } from "../../../components/toast";
import type {
  MainReplicaControlStatus,
  ReplicaCollectionTarget,
} from "@tau/database-replication/main/registration";
import type { ReplicaSyncConfiguration } from "@tau/database-replication/schedule";
import { QrCodeSvg } from "@tau/shared/qr-code";
import { useId, useState } from "react";
import { CheckCircle2, CloudAlert, CloudUpload, Copy, Pause, Radio, RefreshCw } from "lucide-react";
import { Checkbox, Switch } from "@tau/ui";
import { GroupLabel } from "../../../components/GroupLabel";
import { GroupCard } from "../components/ui";
import { ActionButton } from "../storage/fields";
import { formatSyncFileSize } from "./format";
import { syncTranslator, useSyncI18n } from "./i18n";
import { MobileConfirmDialog } from "../../../components/MobileConfirmDialog";
import { SyncHelpButton, SyncHelpSheet, type MobileSyncHelpTopic } from "./SyncHelpSheet";

const INTERVAL_OPTIONS: readonly {
  value: ReplicaSyncConfiguration["pollIntervalMs"];
  labelKey: "schedule.min1" | "schedule.min5" | "schedule.min10";
}[] = [
  { value: 60_000, labelKey: "schedule.min1" },
  { value: 300_000, labelKey: "schedule.min5" },
  { value: 600_000, labelKey: "schedule.min10" },
];

function formatLastSynced(timestamp: number | undefined, locale: string): string | null {
  if (!timestamp || !Number.isFinite(timestamp)) return null;
  return new Date(timestamp).toLocaleTimeString(locale, {
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function AutomaticSyncSection(props: {
  readonly deviceName?: string;
  readonly status?: MainReplicaControlStatus;
  readonly schedule?: ReplicaSyncConfiguration;
  readonly scheduleBusy?: boolean;
  readonly syncingNow?: boolean;
  readonly error?: unknown;
  readonly busy: boolean;
  readonly loading: boolean;
  readonly ready: boolean;
  readonly onSet: (enabled: boolean, localReadOnlyPlugins?: readonly string[]) => void;
  readonly onRead: () => void;
  readonly onSyncNow?: () => Promise<unknown> | void;
  readonly onConfigure?: (patch: Partial<ReplicaSyncConfiguration>) => Promise<unknown> | void;
  readonly onDiagnostics?: () => Promise<ReplicaDiagnosticSummary>;
  readonly onDescribePairing?: () => Promise<string>;
  readonly onRetire?: (actor: string) => void;
  readonly onCancelCollection?: (id: string, target?: ReplicaCollectionTarget) => void;
}) {
  const { locale } = useSyncI18n();
  const downloadModeName = useId();
  const [copying, setCopying] = useState(false);
  const [retiring, setRetiring] = useState<string>();
  const [helpTopic, setHelpTopic] = useState<MobileSyncHelpTopic | null>(null);
  const [pairingOpen, setPairingOpen] = useState(false);
  const [pairingLoading, setPairingLoading] = useState(false);
  const [localPairing, setLocalPairing] = useState("");
  const [pairingError, setPairingError] = useState("");
  const [showQr, setShowQr] = useState(true);

  const deviceToRemove = props.status?.runtime.peers?.devices.find(
    device => device.actor === retiring && !device.current && device.state !== "retired"
  );
  const registration = props.status?.registration;
  const canAddDevice = Boolean(
    registration?.enabled && registration.phase === "active" && props.onDescribePairing
  );
  const collections = [
    {
      target: "resources" as const,
      prefix: "automatic.collection" as const,
      value: props.status?.runtime.collection,
    },
    {
      target: "history" as const,
      prefix: "automatic.historyCollection" as const,
      value: props.status?.runtime.historyCollection,
    },
  ];
  const activeCollections = collections.filter(item =>
    item.value?.plans.some(plan => plan.phase === "waiting" || plan.phase === "quarantine")
  );
  const pending = !registration ? (props.status?.pluginStorage?.undeclared ?? []) : [];
  const pendingKey = JSON.stringify(pending.map(item => [item.pluginId, item.total]));
  const [consent, setConsent] = useState<string>();
  const localOnly = consent === pendingKey;
  const failure = props.error ?? props.status?.runtime.error;

  const phase = props.loading
    ? "reading"
    : !props.status && failure
      ? "error"
      : !registration
        ? "off"
        : !registration.enabled
          ? "paused"
          : props.status?.runtime.phase === "error" ||
              (registration.phase === "requested" && failure !== undefined && !props.busy)
            ? "error"
            : registration.phase === "requested"
              ? "preparing"
              : props.status?.runtime.phase === "idle"
                ? "current"
                : props.status?.runtime.phase === "syncing"
                  ? "syncing"
                  : "waiting";

  const schedule = props.schedule;
  const intervalMin = schedule ? Math.round(schedule.pollIntervalMs / 60_000) : 0;
  const watchState = props.status?.runtime.watchState;
  const isRealtimeConnected = Boolean(
    registration?.enabled && schedule?.autoSyncEnabled && watchState === "connected"
  );
  const isRealtimeDegraded = Boolean(
    registration?.enabled &&
    schedule?.autoSyncEnabled &&
    (watchState === "reconnecting" || watchState === "disconnected")
  );
  const isManualOff = Boolean(registration?.enabled && schedule && !schedule.autoSyncEnabled);
  const isManualPending = Boolean(isManualOff && props.status?.runtime.pendingLocal);
  const lastSyncedText = formatLastSynced(props.status?.runtime.lastSyncedAt, locale);
  const lastSyncedLine = lastSyncedText
    ? syncTranslator.t("automatic.lastSynced", { time: lastSyncedText })
    : "";

  const handleTogglePairing = async () => {
    if (pairingOpen) {
      setPairingOpen(false);
      return;
    }
    setPairingOpen(true);
    if (localPairing || !props.onDescribePairing) return;
    setPairingLoading(true);
    setPairingError("");
    try {
      const value = await props.onDescribePairing();
      setLocalPairing(value);
    } catch (issue) {
      setPairingError(issue instanceof Error ? issue.message : String(issue));
    } finally {
      setPairingLoading(false);
    }
  };

  const [pendingMessage, setPendingMessage] = useState<string>();
  const openReport = (message: string) => {
    prepareSyncFeedback(message);
    getNavigator().push("settingsModule", { module: "feedback" });
  };
  const reportIssue = async () => {
    if (!props.onDiagnostics) return;
    setCopying(true);
    try {
      const message = replicaFeedbackMessage(
        syncTranslator.t("automatic.feedbackIntro"),
        await props.onDiagnostics(),
        APP_FEEDBACK_LIMITS.message,
        props.status?.runtime.phase
      );
      if (hasFeedbackDraft()) setPendingMessage(message);
      else openReport(message);
    } catch {
      toast.error(syncTranslator.t("automatic.feedbackFailed"));
    } finally {
      setCopying(false);
    }
  };
  const handleCopyDiagnostics = async () => {
    if (!props.onDiagnostics) return;
    setCopying(true);
    try {
      const text = Promise.resolve()
        .then(() => props.onDiagnostics?.())
        .then(summary => JSON.stringify(summary, null, 2));
      if (typeof ClipboardItem !== "undefined" && navigator.clipboard.write) {
        await navigator.clipboard.write([
          new ClipboardItem({
            "text/plain": text.then(value => new Blob([value], { type: "text/plain" })),
          }),
        ]);
      } else {
        await navigator.clipboard.writeText(await text);
      }
      toast.success(syncTranslator.t("automatic.diagnosticsCopied"));
    } catch {
      toast.error(syncTranslator.t("automatic.diagnosticsFailed"));
    } finally {
      setCopying(false);
    }
  };

  const feedbackActions = props.onDiagnostics && (
    <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
      <button
        type="button"
        disabled={copying || props.busy}
        className="text-tau-sm text-accent-text"
        onClick={() => void reportIssue()}
      >
        {syncTranslator.t("automatic.feedback")}
      </button>
      <SyncHelpButton topic="errorRecovery" onOpen={setHelpTopic} />
      <button
        type="button"
        disabled={copying || props.loading || props.busy}
        onClick={() => void handleCopyDiagnostics()}
        className="text-ink-2 text-tau-sm inline-flex items-center gap-1 font-medium disabled:opacity-50"
      >
        <Copy size={13} aria-hidden="true" />
        {syncTranslator.t("automatic.diagnostics")}
      </button>
      <SyncHelpButton topic="diagnostics" onOpen={setHelpTopic} />
      <MobileConfirmDialog
        open={pendingMessage !== undefined}
        title={syncTranslator.t("automatic.replaceDraft")}
        onCancel={() => setPendingMessage(undefined)}
        onConfirm={() => {
          if (!pendingMessage) return;
          try {
            openReport(pendingMessage);
          } catch {
            toast.error(syncTranslator.t("automatic.feedbackFailed"));
          } finally {
            setPendingMessage(undefined);
          }
        }}
      />
    </div>
  );
  /* ── 未启用增量同步：紧凑引导卡 ── */
  if (!registration) {
    return (
      <>
        <GroupLabel>{syncTranslator.t("automatic.title")}</GroupLabel>
        <section className="setting-group space-y-3 px-[18px] py-4">
          <div className="flex items-center justify-between gap-2">
            <p role="status" className="text-ink-1 text-tau-body font-medium">
              {syncTranslator.t(`automatic.${props.busy ? "preparing" : phase}`)}
            </p>
          </div>
          <p className="text-ink-2 text-tau-sm">{syncTranslator.t("automatic.enableHint")}</p>
          {props.busy && (
            <ReplicaProgress progress={props.status?.runtime.progress ?? { stage: "preparing" }} />
          )}
          {failure !== undefined && (
            <p role="alert" className="text-danger text-tau-sm">
              {String(failure).includes("REPLICA_BACKUP_FAILED")
                ? syncTranslator.t("automatic.backupFailed")
                : failure instanceof Error
                  ? failure.message
                  : String(failure)}
            </p>
          )}
          {pending.length > 0 && (
            <div className="space-y-2">
              <p className="text-ink-2 text-tau-sm">
                {syncTranslator.t("automatic.pluginPreparation")}
              </p>
              <ul className="text-ink-2 text-tau-sm space-y-1">
                {pending.map(item => (
                  <li key={item.pluginId}>
                    {syncTranslator.t("automatic.pluginLegacyCount", {
                      pluginId: item.pluginId,
                      count: item.total,
                    })}
                  </li>
                ))}
              </ul>
              <div className="flex items-center gap-2">
                <div className="text-ink-1 text-tau-sm">
                  <Checkbox
                    checked={localOnly}
                    label={syncTranslator.t("automatic.pluginLocalOnly")}
                    disabled={props.busy || props.loading}
                    onChange={event => setConsent(event.target.checked ? pendingKey : undefined)}
                  />
                </div>
                <SyncHelpButton topic="legacyPlugins" onOpen={setHelpTopic} />
              </div>
            </div>
          )}
          <div className="flex gap-2">
            <ActionButton
              emphasis
              busy={props.busy}
              disabled={
                props.busy ||
                props.loading ||
                !props.status ||
                (pending.length > 0 && !localOnly) ||
                !props.ready
              }
              label={syncTranslator.t("automatic.enable")}
              onClick={() =>
                props.onSet(
                  true,
                  pending.length && localOnly ? pending.map(item => item.pluginId) : undefined
                )
              }
            />
            {pending.length > 0 && (
              <ActionButton
                emphasis={false}
                disabled={props.busy || props.loading}
                label={syncTranslator.t("automatic.refresh")}
                onClick={props.onRead}
              />
            )}
          </div>
          {feedbackActions}
        </section>
        <SyncHelpSheet topic={helpTopic} onClose={() => setHelpTopic(null)} />
      </>
    );
  }

  /* ── 已启用增量同步：状态头 + 自动同步（方案 A）+ 附件下载方式 + 设备与参与整理 ── */
  const hero = (() => {
    if (phase === "error")
      return {
        tone: "bg-danger-soft text-danger",
        icon: <CloudAlert size={30} strokeWidth={1.9} />,
        title: syncTranslator.t("automatic.error"),
        desc: failure instanceof Error ? failure.message : failure ? String(failure) : "",
      };
    if (phase === "paused")
      return {
        tone: "bg-warn-soft text-warn",
        icon: <Pause size={30} strokeWidth={1.9} />,
        title: syncTranslator.t("automatic.paused"),
        desc: "",
      };
    if (phase === "preparing" || phase === "syncing" || props.syncingNow)
      return {
        tone: "bg-accent-soft text-accent-text",
        icon: (
          <RefreshCw
            size={30}
            strokeWidth={1.9}
            className="animate-spin [animation-duration:1.6s]"
          />
        ),
        title: syncTranslator.t(
          phase === "preparing" ? "automatic.preparing" : "automatic.syncing"
        ),
        desc: "",
      };
    if (isManualPending)
      return {
        tone: "bg-info-soft text-info",
        icon: <CloudUpload size={30} strokeWidth={1.9} />,
        title: syncTranslator.t("automatic.manualPending"),
        desc: syncTranslator.t("automatic.manualPendingDesc"),
      };
    if (isManualOff)
      return {
        tone: "bg-accent-soft text-accent-text",
        icon: <CheckCircle2 size={30} strokeWidth={1.9} />,
        title: syncTranslator.t("automatic.manualClosed"),
        desc: syncTranslator.t("automatic.manualClosedDesc"),
      };
    if (isRealtimeConnected)
      return {
        tone: "bg-ok-soft text-ok",
        icon: <Radio size={30} strokeWidth={1.9} />,
        title: syncTranslator.t("automatic.realtimeConnected"),
        desc: syncTranslator.t("automatic.realtimeConnectedDesc"),
      };
    if (isRealtimeDegraded)
      return {
        tone: "bg-warn-soft text-warn",
        icon: <Radio size={30} strokeWidth={1.9} />,
        title: syncTranslator.t("automatic.realtimeDegraded"),
        desc: syncTranslator.t("automatic.realtimeDegradedDesc", { minutes: intervalMin }),
      };
    return {
      tone: "bg-ok-soft text-ok",
      icon: <CheckCircle2 size={30} strokeWidth={1.9} />,
      title: syncTranslator.t(`automatic.${phase}`),
      desc: lastSyncedLine,
    };
  })();

  return (
    <>
      <section className="setting-group space-y-3 px-[18px] pt-5 pb-4 text-center">
        <span
          className={`mx-auto grid h-[68px] w-[68px] place-items-center rounded-full ${hero.tone}`}
        >
          {hero.icon}
        </span>
        <div className="flex flex-wrap items-center justify-center gap-1.5">
          <span className="bg-accent-soft text-accent-text text-tau-micro rounded-full px-2.5 py-0.5 font-semibold">
            {syncTranslator.t("mode.incremental")}
          </span>
          {isRealtimeConnected && (
            <span className="bg-ok-soft text-ok text-tau-micro rounded-full px-2.5 py-0.5 font-semibold">
              {syncTranslator.t("automatic.realtimeConnected")}
            </span>
          )}
        </div>
        <div>
          <h2 role="status" className="text-ink-1 text-tau-title-lg font-extrabold tracking-tight">
            {hero.title}
          </h2>
          <ReplicaProgress progress={props.status?.runtime.progress} />
          {phase === "error" && (
            <p className="text-tau-sm text-ink-2">{syncTranslator.t("help.errorRecovery.body")}</p>
          )}
          {hero.desc && <p className="text-ink-2 text-tau-sm mt-1 leading-relaxed">{hero.desc}</p>}
          {hero.desc && lastSyncedLine && hero.desc !== lastSyncedLine && phase !== "error" && (
            <p className="text-ink-3 text-tau-sm mt-0.5">{lastSyncedLine}</p>
          )}
        </div>

        <div className="space-y-2 pt-1 text-left">
          {registration.enabled && registration.phase === "requested" && phase === "error" && (
            <ActionButton
              emphasis
              busy={props.busy}
              disabled={props.busy || props.loading || !props.ready}
              label={syncTranslator.t("action.retry")}
              onClick={() => props.onSet(true)}
            />
          )}
          {registration.enabled && registration.phase === "active" && props.onSyncNow && (
            <ActionButton
              emphasis
              busy={Boolean(props.syncingNow)}
              disabled={props.busy || props.loading || !props.ready || Boolean(props.syncingNow)}
              label={syncTranslator.t("automatic.syncNow")}
              onClick={() => {
                void Promise.resolve(props.onSyncNow?.())
                  .then(() => toast.success(syncTranslator.t("automatic.syncNowDone")))
                  .catch(() => toast.error(syncTranslator.t("automatic.syncNowFailed")));
              }}
            />
          )}
          <div className="flex gap-2">
            <ActionButton
              emphasis={!registration.enabled}
              busy={props.busy}
              disabled={
                props.busy ||
                props.loading ||
                !props.status ||
                (!registration.enabled && !props.ready)
              }
              label={syncTranslator.t(
                registration.enabled ? "automatic.pause" : "automatic.resume"
              )}
              onClick={() => props.onSet(!registration.enabled)}
            />
            {canAddDevice && (
              <ActionButton
                emphasis={false}
                busy={pairingLoading}
                disabled={props.busy || props.loading}
                label={syncTranslator.t(pairingOpen ? "pair.collapse" : "pair.describe")}
                onClick={() => void handleTogglePairing()}
              />
            )}
          </div>
          {feedbackActions}
        </div>

        {canAddDevice && pairingOpen && (
          <div className="border-line-2 mt-2 space-y-2.5 border-t pt-3 text-left">
            {pairingError ? (
              <p role="alert" className="text-danger text-tau-sm">
                {pairingError}
              </p>
            ) : (
              <>
                {showQr && localPairing && (
                  <div className="border-line-1 bg-surface mx-auto flex w-fit flex-col items-center rounded-2xl border p-3">
                    <QrCodeSvg
                      value={localPairing}
                      size={156}
                      label={syncTranslator.t("pair.qrCaption")}
                      className="rounded-md"
                    />
                    <span className="text-ink-3 text-tau-micro mt-1.5">
                      {syncTranslator.t("pair.qrCaption")}
                    </span>
                  </div>
                )}
                <textarea
                  aria-label={syncTranslator.t("pair.localInfo")}
                  rows={3}
                  readOnly
                  value={localPairing}
                  onFocus={event => event.target.select()}
                  className="border-line-1 bg-page text-ink-1 font-tau-mono text-tau-sm w-full rounded-xl border p-2.5"
                />
                <div className="flex gap-2">
                  <ActionButton
                    emphasis
                    disabled={!localPairing}
                    label={syncTranslator.t("pair.copyPairing")}
                    onClick={() => {
                      if (!localPairing) return;
                      void navigator.clipboard
                        ?.writeText(localPairing)
                        .then(() => toast.success(syncTranslator.t("pair.pairingCopied")));
                    }}
                  />
                  <ActionButton
                    emphasis={false}
                    disabled={!localPairing}
                    label={syncTranslator.t(showQr ? "pair.hideQr" : "pair.showQr")}
                    onClick={() => setShowQr(value => !value)}
                  />
                </div>
              </>
            )}
          </div>
        )}
      </section>

      {/* 自动同步（方案 A：实时推送在线时隐藏同步频率选择器） */}
      {registration.enabled && !schedule && (
        <>
          <GroupLabel>{syncTranslator.t("schedule.title")}</GroupLabel>
          <GroupCard>
            <div className="px-4 py-3">
              <ActionButton
                emphasis={false}
                busy={props.loading}
                disabled={props.busy || props.loading}
                label={syncTranslator.t("automatic.refresh")}
                onClick={props.onRead}
              />
            </div>
          </GroupCard>
        </>
      )}
      {registration.enabled && schedule && props.onConfigure && (
        <>
          <GroupLabel>{syncTranslator.t("schedule.title")}</GroupLabel>
          <GroupCard>
            <div className="flex items-center justify-between gap-3 px-4 py-3">
              <div className="min-w-0 flex-1">
                <div className="text-ink-1 text-tau-body font-medium">
                  {syncTranslator.t("schedule.autoSync")}
                </div>
                <div className="text-ink-3 text-tau-sm">
                  {schedule.autoSyncEnabled
                    ? isRealtimeConnected
                      ? syncTranslator.t("schedule.autoSyncDescRealtime")
                      : isRealtimeDegraded
                        ? syncTranslator.t("schedule.autoSyncDescDegraded", {
                            minutes: intervalMin,
                          })
                        : syncTranslator.t("schedule.autoSyncDescPoll", { minutes: intervalMin })
                    : syncTranslator.t("schedule.autoSyncDescOff")}
                </div>
              </div>
              <Switch
                aria-label={syncTranslator.t("schedule.autoSync")}
                checked={schedule.autoSyncEnabled}
                disabled={Boolean(props.scheduleBusy) || props.busy}
                onCheckedChange={checked => void props.onConfigure?.({ autoSyncEnabled: checked })}
              />
            </div>

            {schedule.autoSyncEnabled && !isRealtimeConnected && (
              <div className="border-line-2 space-y-2 border-t px-4 py-3">
                <div className="flex items-center gap-1.5">
                  <span className="text-ink-1 text-tau-body font-medium">
                    {syncTranslator.t("schedule.frequency")}
                  </span>
                  <SyncHelpButton topic="frequency" onOpen={setHelpTopic} />
                </div>
                {isRealtimeDegraded && (
                  <p className="text-ink-3 text-tau-sm">
                    {syncTranslator.t("schedule.frequencyDegradedHint")}
                  </p>
                )}
                <div className="grid grid-cols-3 gap-1.5">
                  {INTERVAL_OPTIONS.map(option => {
                    const active = schedule.pollIntervalMs === option.value;
                    return (
                      <button
                        key={option.value}
                        type="button"
                        aria-pressed={active}
                        disabled={Boolean(props.scheduleBusy) || props.busy}
                        onClick={() => void props.onConfigure?.({ pollIntervalMs: option.value })}
                        className={`text-tau-sm h-8 rounded-full px-2 whitespace-nowrap transition-colors ${
                          active
                            ? "bg-accent-soft text-accent-text font-semibold"
                            : "bg-page text-ink-2"
                        }`}
                      >
                        {syncTranslator.t(option.labelKey)}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {schedule.autoSyncEnabled && (
              <div className="border-line-2 flex items-center justify-between gap-3 border-t px-4 py-3">
                <div className="text-ink-1 text-tau-body min-w-0 flex-1 font-medium">
                  {syncTranslator.t("schedule.foreground")}
                </div>
                <Switch
                  aria-label={syncTranslator.t("schedule.foreground")}
                  checked={schedule.syncOnForeground}
                  disabled={Boolean(props.scheduleBusy) || props.busy}
                  onCheckedChange={checked =>
                    void props.onConfigure?.({ syncOnForeground: checked })
                  }
                />
              </div>
            )}
          </GroupCard>

          <GroupLabel className="flex items-center gap-1.5">
            <span>{syncTranslator.t("downloadMode.title")}</span>
            <SyncHelpButton topic="downloadMode" onOpen={setHelpTopic} />
          </GroupLabel>
          <GroupCard>
            <div role="radiogroup" aria-label={syncTranslator.t("downloadMode.title")}>
              <label className="flex w-full items-start gap-3 px-4 py-3 text-left has-[:disabled]:opacity-50 has-[:focus-visible]:shadow-[var(--tau-focus-ring)]">
                <input
                  type="radio"
                  name={downloadModeName}
                  value="on-demand"
                  checked={schedule.resourceDownloadMode === "on-demand"}
                  disabled={Boolean(props.scheduleBusy) || props.busy}
                  onChange={() => void props.onConfigure?.({ resourceDownloadMode: "on-demand" })}
                  className="sr-only"
                />
                <span
                  aria-hidden
                  className={`mt-0.5 grid size-4 shrink-0 place-items-center rounded-full border-2 ${
                    schedule.resourceDownloadMode === "on-demand"
                      ? "border-accent"
                      : "border-line-1"
                  }`}
                >
                  {schedule.resourceDownloadMode === "on-demand" && (
                    <span className="bg-accent size-2 rounded-full" />
                  )}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="text-ink-1 text-tau-body inline-flex items-center gap-1.5 font-medium">
                    <span>{syncTranslator.t("downloadMode.onDemand")}</span>
                    <span className="bg-accent-soft text-accent-text text-tau-micro rounded-full px-2 py-0.5 font-semibold">
                      {syncTranslator.t("downloadMode.onDemandBadge")}
                    </span>
                  </span>
                  <span className="text-ink-3 text-tau-sm mt-0.5 block">
                    {syncTranslator.t("downloadMode.onDemandDesc")}
                  </span>
                </span>
              </label>
              <label className="border-line-2 flex w-full items-start gap-3 border-t px-4 py-3 text-left has-[:disabled]:opacity-50 has-[:focus-visible]:shadow-[var(--tau-focus-ring)]">
                <input
                  type="radio"
                  name={downloadModeName}
                  value="idle-prefetch"
                  checked={schedule.resourceDownloadMode === "idle-prefetch"}
                  disabled={Boolean(props.scheduleBusy) || props.busy}
                  onChange={() =>
                    void props.onConfigure?.({ resourceDownloadMode: "idle-prefetch" })
                  }
                  className="sr-only"
                />
                <span
                  aria-hidden
                  className={`mt-0.5 grid size-4 shrink-0 place-items-center rounded-full border-2 ${
                    schedule.resourceDownloadMode === "idle-prefetch"
                      ? "border-accent"
                      : "border-line-1"
                  }`}
                >
                  {schedule.resourceDownloadMode === "idle-prefetch" && (
                    <span className="bg-accent size-2 rounded-full" />
                  )}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="text-ink-1 text-tau-body block font-medium">
                    {syncTranslator.t("downloadMode.idlePrefetch")}
                  </span>
                  <span className="text-ink-3 text-tau-sm mt-0.5 block">
                    {syncTranslator.t("downloadMode.idlePrefetchDesc")}
                  </span>
                </span>
              </label>
            </div>
          </GroupCard>
        </>
      )}

      {props.status?.runtime.deleteForbidden && (
        <p role="status" className="text-ink-1 text-tau-sm px-4 py-2">
          {syncTranslator.t("automatic.collection.deleteForbidden")}
        </p>
      )}
      {activeCollections.length > 0 && (
        <>
          <GroupLabel className="flex items-center gap-1.5">
            <span>{syncTranslator.t("automatic.collection.title")}</span>
            <SyncHelpButton topic="cloudGc" onOpen={setHelpTopic} />
          </GroupLabel>
          <section className="setting-group space-y-2.5 px-[18px] py-3.5">
            <p className="text-ink-3 text-tau-sm">
              {syncTranslator.t("automatic.collection.mobile")}
            </p>
            {activeCollections.map(({ target, prefix, value: collection }) =>
              collection?.plans
                .filter(plan => plan.phase === "waiting" || plan.phase === "quarantine")
                .map(plan => (
                  <div key={plan.id} className="space-y-2">
                    <p role="status" className="text-ink-1 text-tau-body font-medium">
                      {syncTranslator.t(`${prefix}.${plan.phase}`, {
                        count: "objects" in plan ? plan.objects : plan.entries,
                        size:
                          "declaredBytes" in plan
                            ? formatSyncFileSize(plan.declaredBytes, locale)
                            : "",
                      })}
                    </p>
                    {props.onCancelCollection && (
                      <ActionButton
                        emphasis={false}
                        disabled={
                          props.busy || props.loading || !props.ready || !registration.enabled
                        }
                        label={syncTranslator.t("automatic.collection.cancel")}
                        onClick={() => props.onCancelCollection?.(plan.id, target)}
                      />
                    )}
                  </div>
                ))
            )}
          </section>
        </>
      )}

      {/* 已同步设备 */}
      {props.status?.runtime.peers?.devices.length ? (
        <>
          <GroupLabel className="flex items-center gap-1.5">
            <span>{syncTranslator.t("automatic.devices")}</span>
            <SyncHelpButton topic="removeDevice" onOpen={setHelpTopic} />
          </GroupLabel>
          <GroupCard>
            {props.status.runtime.peers.devices.map(device => {
              const at = new Date(device.watermark?.updatedAt ?? NaN);
              return (
                <div
                  key={device.actor}
                  className="border-line-2 flex items-center gap-3 border-t px-4 py-3 first:border-t-0"
                >
                  <div className="min-w-0 flex-1">
                    <div className="text-ink-1 text-tau-body flex flex-wrap items-center gap-1.5 font-medium">
                      <span className="truncate">
                        {device.current && props.deviceName ? props.deviceName : device.name}
                      </span>
                      {device.current && (
                        <span className="bg-accent-soft text-accent-text text-tau-micro rounded-full px-2 py-0.5 font-semibold">
                          {syncTranslator.t("automatic.thisDevice")}
                        </span>
                      )}
                    </div>
                    <div className="text-ink-3 text-tau-sm mt-0.5">
                      {syncTranslator.t(`automatic.device.${device.state}`)} ·{" "}
                      {Number.isFinite(at.getTime())
                        ? at.toLocaleString(locale)
                        : syncTranslator.t("automatic.device.noTime")}
                    </div>
                  </div>
                  {props.onRetire && !device.current && device.state !== "retired" && (
                    <button
                      type="button"
                      disabled={
                        props.busy || props.loading || !props.ready || !registration.enabled
                      }
                      onClick={() => setRetiring(device.actor)}
                      className="bg-danger-soft text-danger text-tau-sm h-8 shrink-0 rounded-full px-3 font-medium disabled:opacity-50"
                    >
                      {syncTranslator.t("automatic.removeDevice")}
                    </button>
                  )}
                </div>
              );
            })}
          </GroupCard>
        </>
      ) : null}

      <MobileConfirmDialog
        open={Boolean(deviceToRemove)}
        title={syncTranslator.t("automatic.removeDevice")}
        description={syncTranslator.t("automatic.removeDeviceDescription")}
        confirmText={syncTranslator.t("automatic.removeDevice")}
        loading={props.busy || props.loading || !props.ready || !registration.enabled}
        onCancel={() => setRetiring(undefined)}
        onConfirm={() => {
          if (
            deviceToRemove &&
            registration.enabled &&
            !props.busy &&
            !props.loading &&
            props.ready
          ) {
            props.onRetire?.(deviceToRemove.actor);
            setRetiring(undefined);
          }
        }}
      />
      <SyncHelpSheet topic={helpTopic} onClose={() => setHelpTopic(null)} />
    </>
  );
}

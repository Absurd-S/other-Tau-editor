// 同步服务页：插件声明的连接表单 + 使用状态。顶栏「保存」显式保存，保存后读取一次云端版本作为连接测试；
// 保存不改变当前选用，「设为同步服务」先探测目标云端，已有数据时再确认。

import { syncTranslator, useSyncI18n } from "./i18n";
import { useEffect, useRef, useState } from "react";
import type { JsonValue } from "@tau/plugins";
import { canonicalJson } from "@tau/db-schema/replication";
import { Check, CircleAlert, Copy, LoaderCircle, RefreshCw } from "lucide-react";
import {
  probeSyncProviderRealtime,
  REVERSE_PROXY_WS_SNIPPET,
  syncProviderSupportsRealtime,
  type SyncRealtimeProbeState,
} from "@tau/plugins/provider-host";
import { PortalScope } from "@tau/ui";
import type { SyncVersionResponse } from "../../../types";
import { useMobilePlugins } from "../../../app/plugins/context";
import { toast } from "../../../components/toast";
import { PageHeader, PageHeaderTextButton } from "../../../components/PageHeader";
import { GroupLabel } from "../../../components/GroupLabel";
import { useAppContext } from "../../../app/AppContext";
import { useEdgeFade } from "../../../hooks/useScrollState";
import { GroupCard, GroupRow } from "../components/ui";
import { ActionButton } from "../storage/fields";
import { useSaveProviderConfig } from "../providerEntries";
import { MobileProviderForm } from "../storage/ProviderForm";
import { UnsupportedProvider, UseRow, useDiscardGuard } from "../storage/providerPage";
import { useProviderDraft } from "../storage/useProviderDraft";
import { useSyncProviders } from "./providers";
import { syncFailureText, syncProviderErrorText } from "./syncErrors";
import { useSyncSwitch } from "./useSyncSwitch";

type ProbeResult =
  | {
      status: "ok";
      versions: SyncVersionResponse;
      latencyMs: number;
      realtime: SyncRealtimeProbeState;
    }
  | { status: "error"; cause: unknown };

function ConnectionRow(props: {
  probing: boolean;
  result: ProbeResult | null;
  realtimeCapable: boolean;
}) {
  useSyncI18n();
  const [proxyOpen, setProxyOpen] = useState(false);
  if (props.probing)
    return (
      <GroupRow>
        <LoaderCircle size={18} className="text-ink-3 animate-spin" aria-hidden="true" />
        <span className="text-ink-2 text-tau-body flex-1">
          {syncTranslator.t("provider.connecting")}
        </span>
      </GroupRow>
    );
  if (!props.result)
    return (
      <GroupRow>
        <span className="text-ink-3 text-tau-meta flex-1">
          {syncTranslator.t("provider.probeHint")}
        </span>
      </GroupRow>
    );
  if (props.result.status === "error")
    return (
      <div className="space-y-2 px-[14px] py-3">
        <div className="flex items-start gap-2.5">
          <CircleAlert size={18} className="text-danger mt-0.5 shrink-0" aria-hidden="true" />
          <span className="text-danger text-tau-meta min-w-0 flex-1 leading-snug">
            {syncTranslator.t("provider.savedFailed", {
              reason: syncFailureText({ cause: props.result.cause, fallback: "error.checkConfig" }),
            })}
          </span>
        </div>
        {props.realtimeCapable && (
          <div className="text-ink-3 text-tau-sm flex items-center gap-2 pl-[28px]">
            {syncTranslator.t("provider.realtimeWaiting")}
          </div>
        )}
      </div>
    );
  const remote = props.result.versions.remoteVersion;
  const showRealtime = props.realtimeCapable || props.result.realtime !== "unsupported";
  return (
    <div className="space-y-2.5 px-[14px] py-3">
      <div className="flex items-start gap-2.5">
        <Check size={18} className="text-ok mt-0.5 shrink-0" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <div className="text-ink-1 text-tau-body font-medium">
            {showRealtime
              ? syncTranslator.t("provider.channelHttp")
              : syncTranslator.t("provider.connected")}
          </div>
          <div className="text-ink-3 text-tau-sm tabular-nums">
            {remote > 0
              ? syncTranslator.t("provider.httpLatencyVersion", {
                  ms: props.result.latencyMs,
                  version: remote,
                })
              : syncTranslator.t("provider.httpLatencyEmpty", { ms: props.result.latencyMs })}
          </div>
        </div>
      </div>
      {showRealtime && (
        <div className="space-y-2">
          <div className="flex items-start gap-2.5">
            <span
              aria-hidden="true"
              className={`mt-1.5 ml-1 size-2 shrink-0 rounded-full ${
                props.result.realtime === "connected" ? "bg-ok" : "bg-warn"
              }`}
            />
            <div className="min-w-0 flex-1">
              <div className="text-ink-2 text-tau-sm leading-snug">
                {props.result.realtime === "connected"
                  ? syncTranslator.t("provider.realtimeReady")
                  : syncTranslator.t("provider.realtimeBlocked")}
              </div>
              {props.result.realtime === "blocked" && (
                <button
                  type="button"
                  className="text-accent-text text-tau-sm mt-1 font-medium"
                  onClick={() => setProxyOpen(value => !value)}
                >
                  {proxyOpen
                    ? syncTranslator.t("provider.hideProxyConfig")
                    : syncTranslator.t("provider.viewProxyConfig")}
                </button>
              )}
            </div>
          </div>
          {props.result.realtime === "blocked" && proxyOpen && (
            <div className="space-y-2">
              <pre className="border-line-1 bg-page font-tau-mono text-ink-1 overflow-x-auto rounded-xl border px-3 py-2 text-[11px] leading-relaxed">
                {REVERSE_PROXY_WS_SNIPPET}
              </pre>
              <button
                type="button"
                className="text-accent-text text-tau-sm inline-flex items-center gap-1.5 font-medium"
                onClick={() => {
                  void navigator.clipboard
                    ?.writeText(REVERSE_PROXY_WS_SNIPPET)
                    .then(() => toast.success(syncTranslator.t("provider.proxyCopied")));
                }}
              >
                <Copy size={13} aria-hidden="true" />
                {syncTranslator.t("provider.copyProxyConfig")}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function SyncProviderPage(props: { providerId: string }) {
  useSyncI18n();
  const app = useAppContext();
  const plugins = useMobilePlugins();
  const scrollRef = useRef<HTMLDivElement>(null);
  useEdgeFade(scrollRef);
  const provider = useSyncProviders().find(item => item.id === props.providerId);
  const setting = app.syncSettings.safeSetting;
  const stored = setting && provider ? provider.stored(setting) : undefined;
  const persist = useSaveProviderConfig("sync");
  const draft = useProviderDraft(
    provider?.form ?? null,
    stored,
    config => persist(props.providerId, config),
    syncProviderErrorText
  );
  const switcher = useSyncSwitch();
  const storedKey = canonicalJson([
    setting?.database.active ?? null,
    props.providerId,
    stored ?? null,
  ]);
  const request = useRef<{ key: string; controller: AbortController } | undefined>(undefined);
  const [probingKey, setProbing] = useState<string | null>(null);
  const [resultSnapshot, setResult] = useState<{ key: string; value: ProbeResult } | null>(null);
  const probing = probingKey === storedKey;
  const result = resultSnapshot?.key === storedKey ? resultSnapshot.value : null;
  useEffect(() => {
    if (request.current?.key !== storedKey) request.current?.controller.abort();
    setResult(previous => (previous?.key === storedKey ? previous : null));
    setProbing(previous => (previous === storedKey ? previous : null));
  }, [storedKey]);
  useEffect(() => () => request.current?.controller.abort(), []);
  const back = useDiscardGuard(draft.dirty, draft.reset);

  if (!provider || !setting || !provider.form)
    return (
      <UnsupportedProvider
        title={syncTranslator.t("service.title")}
        legacy={!!provider && !provider.form}
      />
    );

  const isActive = setting.sync.active === "plugin" && setting.sync.plugin?.id === provider.id;
  const configured = provider.isConfigured(setting);
  const realtimeCapable = syncProviderSupportsRealtime(plugins?.sync, provider.id, stored);

  const runProbe = async (config: JsonValue | undefined = stored) => {
    request.current?.controller.abort();
    const current = {
      key: canonicalJson([setting.database.active, provider.id, config ?? null]),
      controller: new AbortController(),
    };
    request.current = current;
    const active = () => !current.controller.signal.aborted && request.current === current;
    setProbing(current.key);
    const started = performance.now();
    try {
      const { versions, expected } = await switcher.probe(provider.id);
      if (!active() || canonicalJson(expected) !== canonicalJson(config ?? null)) return;
      const latencyMs = Math.max(1, Math.round(performance.now() - started));
      const realtime = await probeSyncProviderRealtime(plugins?.sync, provider.id, expected, {
        signal: current.controller.signal,
      });
      if (active())
        setResult({ key: current.key, value: { status: "ok", versions, latencyMs, realtime } });
    } catch (error) {
      if (active()) setResult({ key: current.key, value: { status: "error", cause: error } });
    } finally {
      if (request.current === current) setProbing(null);
    }
  };

  const save = async () => {
    setResult(null);
    const saved = await draft.save();
    if (!saved) return;
    await runProbe(saved);
  };

  return (
    <PortalScope>
      <div className="mobile-kb-screen bg-page fixed inset-0 z-50 flex flex-col">
        <PageHeader
          title={provider.name}
          onBack={back.request}
          actions={
            <PageHeaderTextButton
              disabled={(!draft.dirty && configured) || draft.saving || probing}
              onClick={() => void save()}
            >
              {draft.saving ? syncTranslator.t("action.saving") : syncTranslator.t("action.save")}
            </PageHeaderTextButton>
          }
        />
        <div
          ref={scrollRef}
          className="edge-fade-scroll mobile-page-scroll flex-1 overflow-y-auto px-4"
        >
          <div className="page-enter space-y-1">
            <GroupLabel>{syncTranslator.t("provider.use")}</GroupLabel>
            <GroupCard>
              <UseRow
                icon={<RefreshCw size={17} strokeWidth={1.9} aria-hidden="true" />}
                title={syncTranslator.t("service.title")}
                active={isActive}
                activeText={syncTranslator.t("provider.inUseHint")}
                idleText={
                  configured
                    ? syncTranslator.t("provider.saved")
                    : syncTranslator.t("provider.configureHint")
                }
                actionLabel={syncTranslator.t("provider.activate")}
                busy={switcher.probing === provider.id}
                disabled={!configured || draft.dirty}
                onAction={() => void switcher.request(provider.id, provider.name)}
              />
            </GroupCard>
            <MobileProviderForm
              form={provider.form}
              values={draft.values}
              errors={draft.errors}
              disabled={draft.saving}
              signal={draft.signal}
              realtimeUrlHint={realtimeCapable}
              onChange={draft.change}
            />
            {draft.error && (
              <p role="alert" className="text-danger text-tau-meta px-[15px] pt-2">
                {draft.error}
              </p>
            )}
            <GroupLabel>{syncTranslator.t("provider.connectionCheck")}</GroupLabel>
            <GroupCard>
              <ConnectionRow probing={probing} result={result} realtimeCapable={realtimeCapable} />
              {configured && !draft.dirty && (
                <div className="border-line-1 border-t px-[14px] py-2.5">
                  <ActionButton
                    emphasis={false}
                    busy={probing}
                    disabled={probing || draft.saving}
                    label={syncTranslator.t("provider.retest")}
                    onClick={() => void runProbe()}
                  />
                </div>
              )}
            </GroupCard>
          </div>
        </div>
        {switcher.sheet}
        {back.sheet}
      </div>
    </PortalScope>
  );
}

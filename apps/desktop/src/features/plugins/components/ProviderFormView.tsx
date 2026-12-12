import type { SettingsDraftFeedback } from "@tau/plugins/settings-draft";
import { canonicalJson } from "@tau/db-schema/replication";
import {
  pluginControlsTranslator,
  usePluginControlsI18n,
  pluginControlsFeedback,
  PluginControlsError,
  pluginControlsFailure,
} from "../controls.i18n";
/* eslint-disable react-refresh/only-export-components -- 表单视图与同域的存储绑定 hook 一起导出 */
/**
 * 声明式提供方设置（插件详情 › 设置）：渲染为一张设置卡片，字段分组是卡内小节。
 * 在插件设置分区内经 useSettingsDraft 交给宿主的悬浮保存条与离开确认；分区外（无草稿控制器）保存栏在卡脚。
 * 配置存哪里、保存后是否测试、卡头显示什么，由调用方传入的绑定决定；
 * 同步与资源存储的绑定见 useStorageBinding（保存不改变当前选用）。
 */

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { CircleAlert, CircleCheck, Copy, Image, LoaderCircle, RefreshCw } from "lucide-react";
import {
  isProviderFieldError,
  isProviderFormComplete,
  providerFormFields,
  useSettingsDraft,
  mergeProviderFormValues,
  patchProviderFormValues,
  readProviderFormValues,
  validateProviderFormValues,
  type JsonValue,
  type PluginContext,
  type ProviderForm,
  type SettingsDraftChange,
} from "@tau/plugins";
import {
  probeSyncProviderRealtime,
  REVERSE_PROXY_WS_SNIPPET,
  syncProviderSupportsRealtime,
  type SyncRealtimeProbeState,
} from "@tau/plugins/provider-host";
import { Button, cn, toast } from "@tau/ui";
import { rendererSyncRegistry } from "@/app/plugins/sync-registry";
import { StatusChip } from "@/features/settings/components/StatusChip";
import useSettingStore, { EImageBed, ESync } from "@/stores/useSettingStore";
import { useSyncProviderSwitch } from "@/hooks/useSyncProviderSwitch";
import {
  probeRemoteDatabaseVersion,
  saveProviderConfig,
  selectUploadTarget,
} from "@/services/storage-providers";
import { ProviderFormFields } from "./ProviderFormFields";
import {
  SettingsCard,
  SettingsCardHeader,
  SettingsCardIcon,
  SettingsCardSection,
} from "./SettingsCard";
const t = pluginControlsTranslator.t;

type Values = Record<string, string>;
type Outcome = { tone: "ok" | "danger"; text: string | SettingsDraftFeedback } | null;

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** 离开确认里的修改清单：密钥只说改了，选项显示选项名 */
function describeChanges(form: ProviderForm, baseline: Values, values: Values) {
  const changes: SettingsDraftChange[] = [];
  for (const field of providerFormFields(form)) {
    if (values[field.key] === baseline[field.key]) continue;
    if (field.type === "secret") {
      changes.push({ label: field.label });
      continue;
    }
    const show = (source: Values) => {
      const value = source[field.key] ?? "";
      if (field.type === "choice")
        return field.options.find(option => option.value === value)?.label ?? value;
      if (field.type === "switch") return value === "true" ? t("common.on") : t("common.off");
      if (field.type === "service-choice")
        return value ? source[field.labelKey] || value : t("common.default");
      return value;
    };
    changes.push({ label: field.label, from: show(baseline), to: show(values) });
  }
  return changes;
}

export function useStoredConfig(target: "sync" | "upload", pluginId: string) {
  return useSettingStore(state => {
    const plugin = (target === "sync" ? state.setting.sync : state.setting.imageBed).plugin;
    return plugin && Object.hasOwn(plugin.configurations, pluginId)
      ? (plugin.configurations[pluginId] as JsonValue)
      : undefined;
  });
}

function useIsCurrent(target: "sync" | "upload", pluginId: string) {
  return useSettingStore(state =>
    target === "sync"
      ? state.setting.sync.active === ESync.Plugin && state.setting.sync.plugin?.id === pluginId
      : state.setting.imageBed.active === EImageBed.Plugin &&
        state.setting.imageBed.plugin?.id === pluginId
  );
}

type SyncProbeState =
  | { status: "idle" }
  | { status: "testing" }
  | {
      status: "ok";
      version: number;
      latencyMs: number;
      realtime: SyncRealtimeProbeState;
    }
  | { status: "error"; message: string };

function SyncConnectionSection({
  probe,
  configured,
  realtimeCapable,
  onRetest,
}: {
  probe: SyncProbeState;
  configured: boolean;
  realtimeCapable: boolean;
  onRetest(): void;
}) {
  usePluginControlsI18n();
  const [proxyOpen, setProxyOpen] = useState(false);
  const showRealtime =
    realtimeCapable || (probe.status === "ok" && probe.realtime !== "unsupported");

  return (
    <SettingsCardSection
      title={t("provider.connectionCheck")}
      action={
        configured && (
          <Button
            size="sm"
            variant="ghost"
            icon={RefreshCw}
            loading={probe.status === "testing"}
            onClick={onRetest}
          >
            {t("provider.retest")}
          </Button>
        )
      }
    >
      {probe.status === "idle" ? (
        <p className="text-tau-meta text-ink-3 py-1">{t("provider.checkIdleHint")}</p>
      ) : probe.status === "testing" ? (
        <p role="status" className="text-tau-meta text-ink-2 flex items-center gap-2 py-1">
          <LoaderCircle size={14} className="animate-spin" />
          {t("provider.connecting")}
        </p>
      ) : probe.status === "error" ? (
        <div className="space-y-2 py-1">
          <div role="alert" className="text-tau-meta flex items-center gap-2.5">
            <span aria-hidden className="bg-danger size-[7px] flex-none rounded-full" />
            <span className="text-ink-1 w-[124px] flex-none font-medium">
              {showRealtime ? t("provider.channelHttp") : t("provider.channelService")}
            </span>
            <span className="text-danger min-w-0 flex-1 break-words">{probe.message}</span>
          </div>
          {showRealtime && (
            <div className="text-tau-meta text-ink-3 flex items-center gap-2.5">
              <span aria-hidden className="bg-ink-3/50 size-[7px] flex-none rounded-full" />
              <span className="text-ink-2 w-[124px] flex-none font-medium">
                {t("provider.channelRealtime")}
              </span>
              <span className="min-w-0 flex-1">{t("provider.realtimeWaiting")}</span>
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-2 py-1">
          <div role="status" className="text-tau-meta flex items-center gap-2.5">
            <span aria-hidden className="bg-ok size-[7px] flex-none rounded-full" />
            <span className="text-ink-1 w-[124px] flex-none font-medium">
              {showRealtime ? t("provider.channelHttp") : t("provider.channelService")}
            </span>
            <span className="text-ink-2 min-w-0 flex-1 tabular-nums">
              {probe.version > 0
                ? t("provider.httpConnectedVersion", {
                    ms: probe.latencyMs,
                    version: probe.version,
                  })
                : t("provider.httpConnectedEmpty", { ms: probe.latencyMs })}
            </span>
          </div>
          {showRealtime && (
            <div className="space-y-2">
              <div className="text-tau-meta flex flex-wrap items-center gap-2.5">
                <span
                  aria-hidden
                  className={cn(
                    "size-[7px] flex-none rounded-full",
                    probe.realtime === "connected" ? "bg-ok" : "bg-warn"
                  )}
                />
                <span className="text-ink-1 w-[124px] flex-none font-medium">
                  {t("provider.channelRealtime")}
                </span>
                <span className="text-ink-2 min-w-0 flex-1">
                  {probe.realtime === "connected"
                    ? t("provider.realtimeReady")
                    : t("provider.realtimeBlocked")}
                </span>
                {probe.realtime === "blocked" && (
                  <Button size="sm" variant="ghost" onClick={() => setProxyOpen(value => !value)}>
                    {proxyOpen ? t("provider.hideProxyConfig") : t("provider.viewProxyConfig")}
                  </Button>
                )}
              </div>
              {probe.realtime === "blocked" && proxyOpen && (
                <div className="space-y-2 pt-1">
                  <pre className="border-line-1 bg-subtle font-tau-mono text-tau-micro text-ink-1 overflow-x-auto rounded-lg border px-3 py-2.5 leading-relaxed">
                    {REVERSE_PROXY_WS_SNIPPET}
                  </pre>
                  <Button
                    size="sm"
                    variant="secondary"
                    icon={Copy}
                    onClick={() => {
                      void navigator.clipboard
                        ?.writeText(REVERSE_PROXY_WS_SNIPPET)
                        .then(() => toast.success(t("provider.proxyCopied")));
                    }}
                  >
                    {t("provider.copyProxyConfig")}
                  </Button>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </SettingsCardSection>
  );
}

function CapabilityHeader({
  target,
  pluginId,
  name,
  configured,
  realtimeCapable,
  realtimeReady,
  probePassed,
}: {
  target: "sync" | "upload";
  pluginId: string;
  name: string;
  configured: boolean;
  realtimeCapable?: boolean;
  realtimeReady?: boolean;
  probePassed?: boolean;
}) {
  usePluginControlsI18n();
  const current = useIsCurrent(target, pluginId);
  const switcher = useSyncProviderSwitch();
  const Icon = target === "sync" ? RefreshCw : Image;
  return (
    <SettingsCardHeader
      icon={
        <SettingsCardIcon
          icon={Icon}
          className={target === "sync" ? "bg-tag-2-soft text-tag-2" : "bg-tag-4-soft text-tag-4"}
        />
      }
      title={target === "sync" ? t("provider.sync") : t("provider.storage")}
      status={
        (current || realtimeCapable) && (
          <span className="inline-flex items-center gap-1.5">
            {current && <StatusChip tone="ok">{t("provider.using")}</StatusChip>}
            {realtimeCapable && (
              <StatusChip tone={realtimeReady ? "ok" : "accent"}>
                {realtimeReady ? t("provider.realtimeReadyBadge") : t("provider.realtimeSupported")}
              </StatusChip>
            )}
          </span>
        )
      }
      description={
        current
          ? target === "sync"
            ? t("provider.syncUsing")
            : t("provider.uploadUsing")
          : configured
            ? t("provider.savedNotUsing")
            : t("provider.configure")
      }
      actions={
        <>
          {!current && (
            <Button
              size="sm"
              variant={probePassed && configured ? "primary" : "secondary"}
              disabled={!configured}
              loading={switcher.probing === pluginId}
              loadingText={t("provider.connecting")}
              onClick={() =>
                target === "sync"
                  ? void switcher.request(pluginId, name)
                  : selectUploadTarget(pluginId)
              }
            >
              {target === "sync" ? t("provider.useSync") : t("provider.useUpload")}
            </Button>
          )}
          {switcher.dialog}
        </>
      }
    />
  );
}

/** 表单与宿主存储的连接：读已存配置、写回配置，可选的保存后测试与头部卡片。 */
export interface ProviderFormBinding {
  stored: JsonValue | undefined;
  persist(config: JsonValue): Promise<void>;
  /** 保存成功后执行（如连接测试），返回结果行文案；抛错时提示「已保存，但…」 */
  afterSave?(config: JsonValue): Promise<string | SettingsDraftFeedback>;
  /** 保存中的进度文案 */
  savingText?: string;
  saveLabel?: string;
  /** 卡头（选用状态、账号身份等），见 SettingsCardHeader */
  header?: ReactNode;
  /** 字段之后的附加卡内小节（如同步服务的双通道连接检测） */
  extraSection?: ReactNode;
  /** 地址字段是否推导并提示实时通道预览 */
  realtimeUrlHint?: boolean;
  /** 自动保存（停止输入片刻、离开时落盘），不显示保存栏；所在容器自带「修改自动保存」语义时使用 */
  autoSave?: boolean;
  /** 字段布局，见 ProviderFormFields */
  layout?: "rows" | "inline";
}

const AUTO_SAVE_DELAY = 600;

export function useStorageBinding(
  target: "sync" | "upload",
  pluginId: string,
  name: string,
  form: ProviderForm
): ProviderFormBinding {
  const stored = useStoredConfig(target, pluginId);
  const configured = isProviderFormComplete(form, stored);
  const realtimeCapable =
    target === "sync" && syncProviderSupportsRealtime(rendererSyncRegistry, pluginId, stored);
  const storedKey = canonicalJson([target, pluginId, stored ?? null]);
  const request = useRef<{ key: string; controller: AbortController } | undefined>(undefined);
  const [probeSnapshot, setProbe] = useState<{ key: string; value: SyncProbeState }>();
  const probe: SyncProbeState =
    probeSnapshot?.key === storedKey ? probeSnapshot.value : { status: "idle" };
  useEffect(() => {
    if (request.current?.key !== storedKey) request.current?.controller.abort();
    setProbe(previous => (previous?.key === storedKey ? previous : undefined));
  }, [storedKey]);
  useEffect(() => () => request.current?.controller.abort(), []);

  const runProbe = async (config: JsonValue): Promise<SettingsDraftFeedback> => {
    request.current?.controller.abort();
    const current = {
      key: canonicalJson([target, pluginId, config]),
      controller: new AbortController(),
    };
    request.current = current;
    const active = () => !current.controller.signal.aborted && request.current === current;
    setProbe({ key: current.key, value: { status: "testing" } });
    const started = performance.now();
    try {
      const remote = await probeRemoteDatabaseVersion(pluginId, config);
      if (!active()) throw new DOMException("连接检测已失效", "AbortError");
      const latencyMs = Math.max(1, Math.round(performance.now() - started));
      const realtime = await probeSyncProviderRealtime(rendererSyncRegistry, pluginId, config, {
        signal: current.controller.signal,
      });
      if (active())
        setProbe({
          key: current.key,
          value: { status: "ok", version: remote.version, latencyMs, realtime },
        });
      if (realtime === "connected") return pluginControlsFeedback("provider.connectedRealtime");
      if (realtime === "blocked")
        return pluginControlsFeedback("provider.connectedRealtimeBlocked");
      return remote.version > 0
        ? pluginControlsFeedback("provider.connectedVersion", { version: remote.version })
        : pluginControlsFeedback("provider.connectedEmpty");
    } catch (error) {
      if (active())
        setProbe({ key: current.key, value: { status: "error", message: errorText(error) } });
      throw error;
    }
  };

  return {
    stored,
    persist: config => saveProviderConfig(target, pluginId, config),
    afterSave: target === "sync" ? runProbe : undefined,
    savingText: target === "sync" ? t("provider.savingTest") : undefined,
    saveLabel: target === "sync" ? t("provider.saveTest") : undefined,
    realtimeUrlHint: realtimeCapable,
    header: (
      <CapabilityHeader
        target={target}
        pluginId={pluginId}
        name={name}
        configured={configured}
        realtimeCapable={realtimeCapable}
        realtimeReady={probe.status === "ok" && probe.realtime === "connected"}
        probePassed={probe.status === "ok"}
      />
    ),
    extraSection:
      target === "sync" ? (
        <SyncConnectionSection
          probe={probe}
          configured={configured}
          realtimeCapable={realtimeCapable}
          onRetest={() => {
            if (stored !== undefined) void runProbe(stored).catch(() => undefined);
          }}
        />
      ) : undefined,
  };
}

export function ProviderFormView({
  form,
  context,
  binding,
  children,
  changed = false,
  onReset,
}: {
  form: ProviderForm;
  context: PluginContext;
  binding: ProviderFormBinding;
  /** 字段小节之后、卡脚之前的宿主小节（如账号的模型列表），随同一次保存提交 */
  children?: ReactNode;
  /** 宿主控件有未保存的修改 */
  changed?: boolean;
  onReset?(): void;
}) {
  usePluginControlsI18n();
  const { stored } = binding;
  const storedKey = JSON.stringify(stored ?? null);
  // 已存配置变化（保存成功、同步回写）后以新值为基线
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const baseline = useMemo(() => readProviderFormValues(form, stored), [form, storedKey]);
  const [values, setValues] = useState<Values>(baseline);
  const [fieldErrors, setFieldErrors] = useState<
    Record<string, { message: string } | { required: true }>
  >({});
  const errors = Object.fromEntries(
    Object.entries(fieldErrors).map(([key, value]) => [
      key,
      "message" in value
        ? value.message
        : t("field.required", {
            field: providerFormFields(form).find(field => field.key === key)?.label ?? key,
          }),
    ])
  );
  const setMissing = (missing: Record<string, string>) =>
    setFieldErrors(
      Object.fromEntries(Object.keys(missing).map(key => [key, { required: true as const }]))
    );
  const [saving, setSaving] = useState(false);
  const [outcome, setOutcome] = useState<Outcome>(null);
  const dirty = changed || Object.keys(values).some(key => values[key] !== baseline[key]);
  const configured = isProviderFormComplete(form, stored);

  const patch = (key: string, value: string) => {
    setValues(previous => patchProviderFormValues(form, previous, key, value));
    setFieldErrors(previous => {
      if (!previous[key]) return previous;
      const next = { ...previous };
      delete next[key];
      return next;
    });
    setOutcome(null);
  };

  // 自动保存时串行写入：进行中再次触发只记一次，结束后按最新值补写
  const inFlight = useRef(false);
  const again = useRef(false);
  const valuesRef = useRef(values);
  valuesRef.current = values;

  // 写入并返回结果文案；字段错误标在字段上后抛出，由调用方显示
  const commit = async (values: Values): Promise<string | SettingsDraftFeedback> => {
    let prepared: Values;
    try {
      prepared = form.beforeSave ? { ...(await form.beforeSave(values, context.signal)) } : values;
    } catch (error) {
      if (isProviderFieldError(error)) setFieldErrors({ [error.key]: { message: error.message } });
      throw error;
    }
    context.signal.throwIfAborted();
    const config = mergeProviderFormValues(stored, prepared);
    await binding.persist(config);
    context.signal.throwIfAborted();
    // 保存期间用户继续输入时保留输入，基线随已存配置更新
    if (valuesRef.current === values) setValues(readProviderFormValues(form, config));
    if (!binding.afterSave) return pluginControlsFeedback("provider.configSaved");
    try {
      return await binding.afterSave(config);
    } catch (error) {
      throw new PluginControlsError(
        "provider.savedConnectionFailed",
        `配置已保存，但连接失败：${errorText(error)}`,
        {
          get error() {
            return pluginControlsFailure(error);
          },
        },
        { cause: error }
      );
    }
  };

  const save = async () => {
    if (inFlight.current) {
      again.current = true;
      return;
    }
    const values = valuesRef.current;
    // 自动保存允许保存未填完的草稿，完整性由所在页面的连接检测说明
    const missing = binding.autoSave ? {} : validateProviderFormValues(form, values);
    setMissing(missing);
    if (Object.keys(missing).length > 0) return;
    inFlight.current = true;
    setSaving(true);
    setOutcome(null);
    try {
      setOutcome({ tone: "ok", text: await commit(values) });
    } catch (error) {
      if (!context.signal.aborted && !isProviderFieldError(error))
        setOutcome({
          tone: "danger",
          text: {
            get message() {
              return pluginControlsFailure(error);
            },
          },
        });
    } finally {
      inFlight.current = false;
      if (!context.signal.aborted) setSaving(false);
      if (again.current && !context.signal.aborted) {
        again.current = false;
        void saveRef.current();
      }
    }
  };

  const reset = () => {
    setValues(baseline);
    onReset?.();
    setFieldErrors({});
    setOutcome(null);
  };

  // 插件设置分区内：保存条、⌘S 与离开确认由宿主承担
  const missing = validateProviderFormValues(form, values);
  const errorCount = Object.keys(missing).length;
  const draft = useSettingsDraft({
    dirty: !binding.autoSave && dirty,
    errors: errorCount,
    changes: [
      ...describeChanges(form, baseline, values),
      ...(changed ? [{ label: t("common.model") }] : []),
    ],
    saveLabel: binding.saveLabel,
    savingText: binding.savingText,
    onInvalid: () => setMissing(missing),
    save: () => commit(valuesRef.current),
    reset,
  });

  // 自动保存：值变化后防抖落盘，卸载时冲掉未到期的修改；校验未过时等用户补全
  const saveRef = useRef(save);
  saveRef.current = save;
  const pendingRef = useRef(false);
  pendingRef.current = dirty;
  useEffect(() => {
    if (!binding.autoSave || !dirty) return;
    const timer = setTimeout(() => void saveRef.current(), AUTO_SAVE_DELAY);
    return () => clearTimeout(timer);
  }, [binding.autoSave, dirty, values]);
  useEffect(
    () => () => {
      if (binding.autoSave && pendingRef.current) void saveRef.current();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  );

  const fields = (
    <ProviderFormFields
      form={form}
      values={values}
      errors={errors}
      disabled={(saving || !!draft?.saving) && !binding.autoSave}
      context={context}
      layout={binding.layout}
      realtimeUrlHint={binding.realtimeUrlHint}
      onChange={patch}
    />
  );
  if (binding.autoSave)
    return (
      <div className="min-w-0">
        {binding.header}
        {fields}
        {outcome?.tone === "danger" && (
          <p
            role="alert"
            className="text-tau-meta text-danger border-line-2 flex items-center gap-1.5 border-t px-3 py-2"
          >
            <CircleAlert size={14} className="flex-none" />
            <span className="min-w-0">
              {typeof outcome.text === "string" ? outcome.text : outcome.text.message}
            </span>
          </p>
        )}
      </div>
    );

  if (draft)
    return (
      <SettingsCard
        header={binding.header}
        footer={
          // 默认值已可用但从未保存：没有改动不会出现保存条，这里给一个保存入口
          stored === undefined &&
          !dirty &&
          errorCount === 0 && (
            <div className="flex items-center gap-2">
              <p className="text-tau-meta text-ink-2 min-w-0 flex-1">{t("provider.unsaved")}</p>
              <Button variant="primary" loading={draft.saving} onClick={() => void draft.save()}>
                {binding.saveLabel ?? t("common.save")}
              </Button>
            </div>
          )
        }
      >
        {fields}
        {binding.extraSection}
        {children}
      </SettingsCard>
    );

  const saveBar = (
    <div className="flex items-center gap-2">
      <p
        role={outcome?.tone === "danger" ? "alert" : "status"}
        className={cn(
          "text-tau-meta flex min-w-0 flex-1 items-center gap-1.5",
          outcome?.tone === "danger" ? "text-danger" : "text-ink-2"
        )}
      >
        {saving ? (
          <>
            <LoaderCircle size={14} className="animate-spin" />
            {binding.savingText ?? t("common.saving")}
          </>
        ) : outcome ? (
          <>
            {outcome.tone === "ok" ? (
              <CircleCheck size={14} className="text-ok flex-none" />
            ) : (
              <CircleAlert size={14} className="flex-none" />
            )}
            <span className="min-w-0">
              {typeof outcome.text === "string" ? outcome.text : outcome.text.message}
            </span>
          </>
        ) : dirty ? (
          t("draft.dirty")
        ) : null}
      </p>
      <Button variant="ghost" disabled={!dirty || saving} onClick={reset}>
        {t("common.reset")}
      </Button>
      <Button variant="primary" disabled={!dirty && configured} loading={saving} onClick={save}>
        {binding.saveLabel ?? t("common.save")}
      </Button>
    </div>
  );
  return (
    <SettingsCard header={binding.header} footer={saveBar}>
      {fields}
      {binding.extraSection}
      {children}
    </SettingsCard>
  );
}

import { pluginPermission, pluginTranslator, usePluginI18n } from "./i18n";
import {
  pluginControlsTranslator,
  pluginControlsNumber,
  usePluginControlsI18n,
} from "./controls.i18n";
import { useSyncExternalStore } from "react";
import { useQuery } from "@tanstack/react-query";
import { ShieldCheck } from "lucide-react";
import { useMobilePluginStatus } from "../../app/plugins/context";
import type { PluginPermissionBroker } from "@tau/plugins/permission-host";
import type { PluginPermission } from "@tau/plugins";
import { describeCenterPermissions } from "@tau/plugins/center";
import { Button, cn } from "@tau/ui";
import { toast } from "../../components/toast";

const tc = pluginControlsTranslator.t;
const tp = pluginTranslator.t;

function statusBadge(state: string | undefined, isPending: boolean) {
  if (state === "always") return { label: tc("permission.always"), tone: "bg-ok-soft text-ok" };
  if (state === "once")
    return { label: tc("permission.allowedOnce"), tone: "bg-info-soft text-info" };
  if (state === "blocked")
    return { label: tc("permission.blocked"), tone: "bg-danger-soft text-danger" };
  if (isPending) return { label: tc("permission.returnToPlugin"), tone: "bg-warn-soft text-warn" };
  return { label: tc("permission.ask"), tone: "bg-hover text-ink-3" };
}

export function PluginPermissionControls({
  broker,
  pluginId,
  pluginName,
  permissions,
  database,
}: {
  broker: PluginPermissionBroker;
  pluginId: string;
  database: string;
  pluginName: string;
  permissions: readonly string[];
}) {
  usePluginI18n();
  usePluginControlsI18n();
  useSyncExternalStore(broker.subscribe, broker.getSnapshot);
  const { reload } = useMobilePluginStatus();
  const usage = useQuery({
    queryKey: ["plugin-permission-usage", database, pluginId],
    queryFn: () => broker.usageFor(pluginId),
    refetchOnWindowFocus: true,
  });
  const states = broker.rowState(pluginId);
  const pending = broker.pendingFor(pluginId);
  const described = describeCenterPermissions([...permissions]);
  const hasUsage = usage.data ? usage.data.read + usage.data.write + usage.data.delete > 0 : false;

  return (
    <>
      <section className="space-y-2">
        <div className="flex items-center justify-between gap-2 px-3">
          <h2 className="text-ink-2 text-[12.5px] font-medium">
            {tp("detail.permissionsDeclared")}
          </h2>
          {described.length > 0 && (
            <span className="text-ink-3 text-[12px] tabular-nums">{described.length}</span>
          )}
        </div>

        {broker.error != null && (
          <div
            role="alert"
            className="bg-danger-soft flex flex-col gap-2 rounded-[14px] p-3.5 text-[12.5px]"
          >
            <p className="text-danger">
              {tc("permission.readFailed", { error: String(broker.error) })}
            </p>
            <Button
              size="sm"
              className="self-start"
              onClick={() =>
                void broker
                  .recover()
                  .then(reload)
                  .catch(error => toast.error(String(error)))
              }
            >
              {tc("permission.reset")}
            </Button>
          </div>
        )}

        {described.length === 0 ? (
          <div className="setting-group flex items-start gap-3 p-4">
            <span className="bg-ok-soft text-ok grid size-8 shrink-0 place-items-center rounded-[10px]">
              <ShieldCheck size={17} aria-hidden />
            </span>
            <div className="min-w-0 space-y-0.5">
              <div className="text-ink-1 text-[14.5px] font-semibold">
                {tp("install.noPermissions")}
              </div>
              <p className="text-ink-2 text-[12.5px] leading-relaxed text-pretty">
                {tp("detail.noPermissionsHint")}
              </p>
            </div>
          </div>
        ) : (
          <ul className="setting-group divide-line-2 flex flex-col divide-y px-4">
            {described.map(item => {
              const permission = item.permission as PluginPermission;
              const state = states[permission];
              const isPending = !state && pending.includes(permission);
              const badge = statusBadge(state, isPending);
              return (
                <li key={permission} className="flex items-center justify-between gap-3 py-3">
                  <div className="min-w-0 space-y-1">
                    <div className="text-ink-1 text-[14.5px] font-medium">
                      {pluginPermission(item.permission)}
                    </div>
                    <span
                      className={cn(
                        "inline-block rounded-full px-2 py-0.5 text-[11px] font-semibold",
                        badge.tone
                      )}
                    >
                      {badge.label}
                    </span>
                  </div>
                  {isPending && (
                    <button
                      type="button"
                      onClick={() =>
                        void broker
                          .requestPending({ id: pluginId, name: pluginName }, permission)
                          .catch(error => toast.error(String(error)))
                      }
                      className="bg-accent text-ink-inverse shrink-0 rounded-[9px] px-3 py-1.5 text-[12px] font-semibold active:opacity-80"
                    >
                      {tc("permission.handle")}
                    </button>
                  )}
                  {state && (
                    <button
                      type="button"
                      onClick={() =>
                        void broker
                          .reset(pluginId, permission)
                          .catch(error => toast.error(String(error)))
                      }
                      className="border-line-1 text-ink-2 active:bg-hover shrink-0 rounded-[9px] border px-2.5 py-1 text-[12px] font-semibold"
                    >
                      {state === "blocked" ? tc("permission.unblock") : tc("permission.revoke")}
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {usage.data && (
        <section className="mt-4 space-y-2">
          <div className="flex items-center justify-between gap-2 px-3">
            <h2 className="text-ink-2 text-[12.5px] font-medium">
              {tc("permission.recentActivity")}
            </h2>
            {!hasUsage && (
              <span className="text-ink-3 text-[12px]">{tc("permission.noActivity")}</span>
            )}
          </div>
          <div className="setting-group p-4">
            <dl className="grid grid-cols-3 gap-3 text-left">
              <div className="min-w-0">
                <dt className="text-ink-3 text-[11.5px]">{tc("permission.read")}</dt>
                <dd
                  className={cn(
                    "mt-0.5 text-[15px] font-semibold tabular-nums",
                    usage.data.read ? "text-ink-1" : "text-ink-3"
                  )}
                >
                  {pluginControlsNumber(usage.data.read)}
                </dd>
              </div>
              <div className="min-w-0">
                <dt className="text-ink-3 text-[11.5px]">{tc("permission.write")}</dt>
                <dd
                  className={cn(
                    "mt-0.5 text-[15px] font-semibold tabular-nums",
                    usage.data.write ? "text-ink-1" : "text-ink-3"
                  )}
                >
                  {pluginControlsNumber(usage.data.write)}
                </dd>
              </div>
              <div className="min-w-0">
                <dt className="text-ink-3 text-[11.5px]">{tc("permission.delete")}</dt>
                <dd
                  className={cn(
                    "mt-0.5 text-[15px] font-semibold tabular-nums",
                    usage.data.delete ? "text-danger" : "text-ink-3"
                  )}
                >
                  {pluginControlsNumber(usage.data.delete)}
                </dd>
              </div>
            </dl>
          </div>
        </section>
      )}
    </>
  );
}

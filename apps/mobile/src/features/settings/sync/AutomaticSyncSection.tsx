import { toast } from "../../../components/toast";
import type { MainReplicaControlStatus } from "@tau/database-replication/main/registration";
import { useState } from "react";
import { Checkbox } from "@tau/ui";
import { GroupLabel } from "../../../components/GroupLabel";
import { ActionButton } from "../storage/fields";
import { formatSyncFileSize } from "./format";
import { syncTranslator, useSyncI18n } from "./i18n";
import { MobileConfirmDialog } from "../../../components/MobileConfirmDialog";

export function AutomaticSyncSection(props: {
  readonly status?: MainReplicaControlStatus;
  readonly error?: unknown;
  readonly busy: boolean;
  readonly loading: boolean;
  readonly ready: boolean;
  readonly onSet: (enabled: boolean, localReadOnlyPlugins?: readonly string[]) => void;
  readonly onRead: () => void;
  readonly onDiagnostics?: () => Promise<unknown>;
  readonly onRetire?: (actor: string) => void;
  readonly onCancelCollection?: (id: string) => void;
}) {
  const { locale } = useSyncI18n();
  const [copying, setCopying] = useState(false);
  const [retiring, setRetiring] = useState<string>();
  const deviceToRemove = props.status?.runtime.peers?.devices.find(
    device => device.actor === retiring && !device.current && device.state !== "retired"
  );
  const registration = props.status?.registration;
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
          : props.status?.runtime.phase === "error"
            ? "error"
            : registration.phase === "requested"
              ? "preparing"
              : props.status?.runtime.phase === "idle"
                ? "current"
                : props.status?.runtime.phase === "syncing"
                  ? "syncing"
                  : "waiting";
  return (
    <>
      <GroupLabel>{syncTranslator.t("automatic.title")}</GroupLabel>
      <section className="setting-group space-y-3 px-[18px] py-4">
        <p className="text-ink-2 text-tau-sm">{syncTranslator.t("automatic.description")}</p>
        <p role="status" className="text-ink-1 text-tau-body">
          {syncTranslator.t(`automatic.${phase}`)}
        </p>
        {failure !== undefined && (
          <p role="alert" className="text-danger text-tau-sm">
            {failure instanceof Error ? failure.message : String(failure)}
          </p>
        )}
        {props.status?.runtime.peers?.devices.length ? (
          <div className="space-y-2">
            <p className="text-tau-body text-ink-1">{syncTranslator.t("automatic.devices")}</p>
            <ul className="text-tau-sm text-ink-2 space-y-2">
              {props.status.runtime.peers.devices.map(device => {
                const at = new Date(device.watermark?.updatedAt ?? NaN);
                return (
                  <li key={device.actor}>
                    <p>
                      {device.name} · {device.actor.slice(0, 8)}
                      {device.current ? ` · ${syncTranslator.t("automatic.thisDevice")}` : ""}
                    </p>
                    <p>
                      {syncTranslator.t(`automatic.device.${device.state}`)} ·{" "}
                      {Number.isFinite(at.getTime())
                        ? at.toLocaleString()
                        : syncTranslator.t("automatic.device.noTime")}
                    </p>
                    {props.onRetire && !device.current && device.state !== "retired" && (
                      <ActionButton
                        emphasis={false}
                        disabled={
                          props.busy || props.loading || !props.ready || !registration?.enabled
                        }
                        label={syncTranslator.t("automatic.removeDevice")}
                        onClick={() => setRetiring(device.actor)}
                      />
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        ) : null}
        {props.status?.runtime.collection && (
          <div className="space-y-2">
            <p className="text-tau-body text-ink-1">
              {syncTranslator.t("automatic.collection.title")}
            </p>
            <p className="text-tau-sm text-ink-2">
              {syncTranslator.t("automatic.collection.mobile")}
            </p>
            <ul className="text-tau-sm text-ink-2 space-y-2">
              {[...props.status.runtime.collection.plans].reverse().map(plan => (
                <li key={plan.id}>
                  <p role="status">
                    {syncTranslator.t(`automatic.collection.${plan.phase}`, {
                      count: plan.objects,
                      size: formatSyncFileSize(plan.declaredBytes, locale),
                    })}
                  </p>
                  {props.onCancelCollection &&
                    (plan.phase === "waiting" || plan.phase === "quarantine") && (
                      <ActionButton
                        emphasis={false}
                        disabled={
                          props.busy || props.loading || !props.ready || !registration?.enabled
                        }
                        label={syncTranslator.t("automatic.collection.cancel")}
                        onClick={() => props.onCancelCollection?.(plan.id)}
                      />
                    )}
                </li>
              ))}
            </ul>
          </div>
        )}
        <MobileConfirmDialog
          open={Boolean(deviceToRemove)}
          title={syncTranslator.t("automatic.removeDevice")}
          description={syncTranslator.t("automatic.removeDeviceDescription")}
          confirmText={syncTranslator.t("automatic.removeDevice")}
          loading={props.busy || props.loading || !props.ready || !registration?.enabled}
          onCancel={() => setRetiring(undefined)}
          onConfirm={() => {
            if (
              deviceToRemove &&
              registration?.enabled &&
              !props.busy &&
              !props.loading &&
              props.ready
            ) {
              props.onRetire?.(deviceToRemove.actor);
              setRetiring(undefined);
            }
          }}
        />
        {pending.length > 0 && (
          <div className="space-y-2">
            <p className="text-ink-2 text-tau-sm">
              {syncTranslator.t("automatic.pluginPreparation")}
            </p>
            <ul className="text-ink-2 text-tau-sm">
              {pending.map(item => (
                <li key={item.pluginId}>
                  {syncTranslator.t("automatic.pluginLegacyCount", {
                    pluginId: item.pluginId,
                    count: item.total,
                  })}
                </li>
              ))}
            </ul>
            <div className="text-ink-1 text-tau-sm">
              <Checkbox
                checked={localOnly}
                label={syncTranslator.t("automatic.pluginLocalOnly")}
                disabled={props.busy || props.loading}
                onChange={event => setConsent(event.target.checked ? pendingKey : undefined)}
              />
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
              (!registration?.enabled && !props.ready)
            }
            label={syncTranslator.t(
              !registration
                ? "automatic.enable"
                : registration.enabled
                  ? "automatic.pause"
                  : "automatic.resume"
            )}
            onClick={() =>
              props.onSet(
                !registration?.enabled,
                pending.length && localOnly ? pending.map(item => item.pluginId) : undefined
              )
            }
          />
          {registration?.enabled && (
            <ActionButton
              emphasis={false}
              disabled={props.busy || props.loading || !props.ready}
              label={syncTranslator.t("action.retry")}
              onClick={() => props.onSet(true)}
            />
          )}
          <ActionButton
            emphasis={false}
            disabled={props.busy || props.loading}
            label={syncTranslator.t("automatic.refresh")}
            onClick={props.onRead}
          />
          {props.onDiagnostics && (
            <ActionButton
              emphasis={false}
              busy={copying}
              disabled={copying || props.loading || props.busy}
              label={syncTranslator.t("automatic.diagnostics")}
              onClick={async () => {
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
                  } else await navigator.clipboard.writeText(await text);
                  toast.success(syncTranslator.t("automatic.diagnosticsCopied"));
                } catch {
                  toast.error(syncTranslator.t("automatic.diagnosticsFailed"));
                } finally {
                  setCopying(false);
                }
              }}
            />
          )}
        </div>
      </section>
    </>
  );
}

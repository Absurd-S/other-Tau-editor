import type {
  MainReplicaControlStatus,
  ReplicaCollectionRequest,
} from "@tau/database-replication/main/registration";
import { useState } from "react";
import { Button, Checkbox, ConfirmDialog, toast } from "@tau/ui";
import { SettingsGroup } from "../components/SettingsGroup";
import { formatSyncFileSize } from "../sync/format";
import { useSyncI18n } from "../sync/i18n";

export function AutomaticSyncSection({
  status,
  error,
  busy,
  ready,
  loading,
  onSet,
  onRead,
  onDiagnostics,
  onRetire,
  onCollection,
}: {
  status?: MainReplicaControlStatus;
  error?: unknown;
  busy: boolean;
  ready: boolean;
  loading: boolean;
  onSet: (enabled: boolean, localReadOnlyPlugins?: readonly string[]) => void;
  onRead: () => void;
  onDiagnostics?: () => Promise<unknown>;
  onRetire?: (actor: string) => void;
  onCollection?: (request: ReplicaCollectionRequest) => void;
}) {
  const { t, locale } = useSyncI18n();
  const [copying, setCopying] = useState(false);
  const [retiring, setRetiring] = useState<string>();
  const deviceToRemove = status?.runtime.peers?.devices.find(
    device => device.actor === retiring && !device.current && device.state !== "retired"
  );
  const registration = status?.registration;
  const collections = [
    {
      target: "resources" as const,
      prefix: "automatic.collection",
      value: status?.runtime.collection,
    },
    {
      target: "history" as const,
      prefix: "automatic.historyCollection",
      value: status?.runtime.historyCollection,
    },
  ] as const;
  const collecting = collections.some(({ value }) =>
    value?.plans.some(plan => plan.phase === "waiting" || plan.phase === "quarantine")
  );
  const collectionDisabled = busy || loading || !ready || !registration?.enabled;

  const pending = !registration ? (status?.pluginStorage?.undeclared ?? []) : [];
  const pendingKey = JSON.stringify(pending.map(item => [item.pluginId, item.total]));
  const [consent, setConsent] = useState<string>();
  const localOnly = consent === pendingKey;
  const failure = error ?? status?.runtime.error;
  const phase = loading
    ? "reading"
    : !status && failure
      ? "error"
      : !registration
        ? "off"
        : !registration.enabled
          ? "paused"
          : status?.runtime.phase === "error"
            ? "error"
            : registration.phase === "requested"
              ? "preparing"
              : status?.runtime.phase === "idle"
                ? "current"
                : status?.runtime.phase === "syncing"
                  ? "syncing"
                  : "waiting";
  return (
    <SettingsGroup title={t("automatic.title")} description={t("automatic.description")}>
      <p role="status" className="text-tau-body text-ink-1">
        {t(`automatic.${phase}`)}
      </p>
      {failure !== undefined && (
        <p role="alert" className="text-danger text-tau-meta mt-2">
          {failure instanceof Error ? failure.message : String(failure)}
        </p>
      )}
      {status?.runtime.peers?.devices.length ? (
        <div className="mt-3 space-y-2">
          <p className="text-tau-body text-ink-1">{t("automatic.devices")}</p>
          <ul className="text-tau-meta text-ink-2 space-y-2">
            {status.runtime.peers.devices.map(device => {
              const at = new Date(device.watermark?.updatedAt ?? NaN);
              return (
                <li key={device.actor}>
                  <p>
                    {device.name} · {device.actor.slice(0, 8)}
                    {device.current ? ` · ${t("automatic.thisDevice")}` : ""}
                  </p>
                  <p>
                    {t(`automatic.device.${device.state}`)} ·{" "}
                    {Number.isFinite(at.getTime())
                      ? at.toLocaleString()
                      : t("automatic.device.noTime")}
                  </p>
                  {onRetire && !device.current && device.state !== "retired" && (
                    <Button
                      disabled={busy || loading || !ready || !registration?.enabled}
                      onClick={() => setRetiring(device.actor)}
                    >
                      {t("automatic.removeDevice")}
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
      {collections.map(
        ({ target, prefix, value: collection }) =>
          collection &&
          onCollection && (
            <div key={target} className="mt-3 space-y-2">
              <p className="text-tau-body text-ink-1">{t(`${prefix}.title`)}</p>
              <p className="text-tau-meta text-ink-2">{t(`${prefix}.description`)}</p>
              {collection.canPlan && (
                <Button
                  disabled={collectionDisabled || collecting}
                  onClick={() => onCollection({ action: "dry-run", target })}
                >
                  {t(`${prefix}.inspect`)}
                </Button>
              )}
              <ul className="text-tau-meta text-ink-2 space-y-2">
                {[...collection.plans].reverse().map(plan => (
                  <li key={plan.id}>
                    <p role="status">
                      {t(`${prefix}.${plan.phase}`, {
                        count: "objects" in plan ? plan.objects : plan.entries,
                        size:
                          "declaredBytes" in plan
                            ? formatSyncFileSize(plan.declaredBytes, locale)
                            : "",
                      })}
                    </p>
                    {plan.phase === "dry-run" && collection.canExecute && (
                      <Button
                        disabled={collectionDisabled || collecting}
                        onClick={() => onCollection({ action: "execute", id: plan.id, target })}
                      >
                        {t(`${prefix}.execute`)}
                      </Button>
                    )}
                    {(plan.phase === "waiting" || plan.phase === "quarantine") && (
                      <Button
                        disabled={collectionDisabled}
                        onClick={() => onCollection({ action: "cancel", id: plan.id, target })}
                      >
                        {t("automatic.collection.cancel")}
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )
      )}
      <ConfirmDialog
        open={Boolean(deviceToRemove)}
        onOpenChange={open => {
          if (!open) setRetiring(undefined);
        }}
        title={t("automatic.removeDevice")}
        context={deviceToRemove?.name}
        description={t("automatic.removeDeviceDescription")}
        confirmText={t("automatic.removeDevice")}
        confirmDisabled={busy || loading || !ready || !registration?.enabled || !deviceToRemove}
        onConfirm={() => {
          if (deviceToRemove && registration?.enabled && !busy && !loading && ready) {
            onRetire?.(deviceToRemove.actor);
            setRetiring(undefined);
          }
        }}
      />
      {pending.length > 0 && (
        <div className="mt-3 space-y-2">
          <p className="text-tau-meta text-ink-2">{t("automatic.pluginPreparation")}</p>
          <ul className="text-tau-meta text-ink-2">
            {pending.map(item => (
              <li key={item.pluginId}>
                {t("automatic.pluginLegacyCount", { pluginId: item.pluginId, count: item.total })}
              </li>
            ))}
          </ul>
          <div className="text-tau-meta text-ink-1">
            <Checkbox
              checked={localOnly}
              label={t("automatic.pluginLocalOnly")}
              disabled={busy || loading}
              onChange={event => setConsent(event.target.checked ? pendingKey : undefined)}
            />
          </div>
        </div>
      )}
      <div className="mt-3 flex gap-2">
        <Button
          variant="primary"
          loading={busy}
          disabled={
            busy ||
            loading ||
            !status ||
            (!registration?.enabled && !ready) ||
            (pending.length > 0 && !localOnly)
          }
          onClick={() =>
            onSet(
              !registration?.enabled,
              pending.length && localOnly ? pending.map(item => item.pluginId) : undefined
            )
          }
        >
          {t(
            !registration
              ? "automatic.enable"
              : registration.enabled
                ? "automatic.pause"
                : "automatic.resume"
          )}
        </Button>
        {registration?.enabled && (
          <Button disabled={busy || loading || !ready} onClick={() => onSet(true)}>
            {t("action.retry")}
          </Button>
        )}
        <Button disabled={busy || loading} onClick={onRead}>
          {t("automatic.refresh")}
        </Button>
        {onDiagnostics && (
          <Button
            disabled={copying || loading || busy}
            onClick={async () => {
              setCopying(true);
              try {
                const text = Promise.resolve()
                  .then(() => onDiagnostics())
                  .then(summary => JSON.stringify(summary, null, 2));
                if (typeof ClipboardItem !== "undefined" && navigator.clipboard.write) {
                  await navigator.clipboard.write([
                    new ClipboardItem({
                      "text/plain": text.then(value => new Blob([value], { type: "text/plain" })),
                    }),
                  ]);
                } else await navigator.clipboard.writeText(await text);
                toast.success(t("automatic.diagnosticsCopied"));
              } catch {
                toast.error(t("automatic.diagnosticsFailed"));
              } finally {
                setCopying(false);
              }
            }}
          >
            {t("automatic.diagnostics")}
          </Button>
        )}
      </div>
    </SettingsGroup>
  );
}

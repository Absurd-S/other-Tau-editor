import { toast } from "../../../components/toast";
import type { MainReplicaControlStatus } from "@tau/database-replication/main/registration";
import { useState } from "react";
import { Checkbox } from "@tau/ui";
import { GroupLabel } from "../../../components/GroupLabel";
import { ActionButton } from "../storage/fields";
import { syncTranslator, useSyncI18n } from "./i18n";

export function AutomaticSyncSection(props: {
  readonly status?: MainReplicaControlStatus;
  readonly error?: unknown;
  readonly busy: boolean;
  readonly loading: boolean;
  readonly ready: boolean;
  readonly onSet: (enabled: boolean, localReadOnlyPlugins?: readonly string[]) => void;
  readonly onRead: () => void;
  readonly onDiagnostics?: () => Promise<unknown>;
}) {
  useSyncI18n();
  const [copying, setCopying] = useState(false);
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

import type { MainReplicaControlStatus } from "@tau/database-replication/main/registration";
import { GroupLabel } from "../../../components/GroupLabel";
import { ActionButton } from "../storage/fields";
import { syncTranslator, useSyncI18n } from "./i18n";

export function AutomaticSyncSection(props: {
  readonly status?: MainReplicaControlStatus;
  readonly error?: unknown;
  readonly busy: boolean;
  readonly loading: boolean;
  readonly ready: boolean;
  readonly onSet: (enabled: boolean) => void;
  readonly onRead: () => void;
}) {
  useSyncI18n();
  const registration = props.status?.registration;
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
        <div className="flex gap-2">
          <ActionButton
            emphasis
            busy={props.busy}
            disabled={
              props.busy ||
              props.loading ||
              !props.status ||
              (!registration?.enabled && !props.ready)
            }
            label={syncTranslator.t(
              !registration
                ? "automatic.enable"
                : registration.enabled
                  ? "automatic.pause"
                  : "automatic.resume"
            )}
            onClick={() => props.onSet(!registration?.enabled)}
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
        </div>
      </section>
    </>
  );
}

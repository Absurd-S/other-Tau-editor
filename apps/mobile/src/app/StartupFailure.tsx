import { useState } from "react";
import { ChevronRight, Share2 } from "lucide-react";
import { Button } from "@tau/ui";
import { MobileConfirmDialog } from "../components/MobileConfirmDialog";
import { shareStartupLogs } from "../services/tauri";
import { useShellI18n } from "./shell.i18n";
import { parseUpgradeRequiredError } from "@tau/shared/upgrade-prompt";
import { ErrorScreen } from "../components/ErrorScreen";
import { mapErrorToMessage } from "../services/errors";
import { MobileStartupUpgradeCard } from "../features/upgradePrompt/UpgradePromptSheet";

export function StartupCodeFailure({
  code,
  detail,
  onRetry,
}: {
  code: string;
  detail: string;
  onRetry(): void;
}) {
  const { t } = useShellI18n();
  const upgradeMatch = parseUpgradeRequiredError(detail) ?? parseUpgradeRequiredError(code);
  if (upgradeMatch) {
    return (
      <MobileStartupUpgradeCard
        request={{
          reason: upgradeMatch.reason,
          minAppVersion: upgradeMatch.minAppVersion,
          rawError: upgradeMatch.rawMessage,
          critical: true,
        }}
        onRetry={onRetry}
      />
    );
  }
  return (
    <StartupFailure
      message={mapErrorToMessage(code, t("startup.failed"))}
      detail={detail}
      onRetry={onRetry}
    />
  );
}

/** 启动必需步骤（读取设置、打开数据库）失败时替代主界面，避免各模块拿着空数据库继续启动。 */
export function StartupFailure({
  message,
  detail,
  onRetry,
}: {
  message: string;
  detail?: string;
  onRetry: () => void;
}) {
  const { t } = useShellI18n();
  return (
    <ErrorScreen
      title={t("failure.title")}
      secondaryAction={<ShareStartupLogs detail={detail || message} />}
      description={message}
      detail={detail}
      retryLabel={t("action.retry")}
      onRetry={onRetry}
    />
  );
}

export function ShareStartupLogs({
  detail,
  variant = "button",
}: {
  detail: string;
  variant?: "button" | "row";
}) {
  const { t } = useShellI18n();
  const [state, setState] = useState<"idle" | "confirm" | "sharing" | "failed">("idle");

  const share = async () => {
    if (state !== "confirm") return;
    setState("sharing");
    try {
      await shareStartupLogs(detail, t("startup.shareLogs"));
      setState("idle");
    } catch {
      setState("failed");
    }
  };

  return (
    <>
      {variant === "row" ? (
        <button
          type="button"
          className="setting-row disabled:opacity-50"
          disabled={state === "sharing"}
          onClick={() => setState("confirm")}
        >
          <span
            className="bg-hover text-ink-2 grid h-8 w-8 shrink-0 place-items-center rounded-[10px]"
            aria-hidden="true"
          >
            <Share2 size={16} strokeWidth={1.95} />
          </span>
          <span className="min-w-0 flex-1">
            <span className="text-ink-1 block truncate text-[15px] font-medium">
              {t("startup.shareLogs")}
            </span>
            {state === "failed" && (
              <span role="status" className="text-danger mt-0.5 block text-[12px] leading-snug">
                {t("startup.shareFailed")}
              </span>
            )}
          </span>
          <ChevronRight
            size={15}
            strokeWidth={2}
            className="text-ink-3 shrink-0"
            aria-hidden="true"
          />
        </button>
      ) : (
        <>
          <Button
            variant="ghost"
            icon={Share2}
            className="mt-2 min-h-11 rounded-full"
            disabled={state === "sharing"}
            onClick={() => setState("confirm")}
          >
            {t("startup.shareLogs")}
          </Button>
          {state === "failed" && (
            <p role="status" className="text-danger text-tau-meta mt-2">
              {t("startup.shareFailed")}
            </p>
          )}
        </>
      )}
      <MobileConfirmDialog
        open={state === "confirm" || state === "sharing"}
        loading={state === "sharing"}
        title={t("startup.shareLogs")}
        description={t("startup.sharePrivacy")}
        confirmText={t("startup.continueShare")}
        onCancel={() => setState("idle")}
        onConfirm={share}
      />
    </>
  );
}

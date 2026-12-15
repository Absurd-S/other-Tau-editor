import { useRef, useState } from "react";
import { Check, ChevronRight, MessageSquare } from "lucide-react";
import { Button } from "@tau/ui";
import { MobileConfirmDialog } from "../components/MobileConfirmDialog";
import { APP_FEEDBACK_LIMITS, submitFeedback } from "../services/appFeedback";
import { osVersionFromUserAgent } from "../features/settings/feedback/environment";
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
      secondaryAction={<UploadStartupFeedback detail={detail || message} />}
      description={message}
      detail={detail}
      retryLabel={t("action.retry")}
      onRetry={onRetry}
    />
  );
}

export function UploadStartupFeedback({
  detail,
  variant = "button",
}: {
  detail: string;
  variant?: "button" | "row";
}) {
  const { t } = useShellI18n();
  const [state, setState] = useState<"idle" | "confirm" | "uploading" | "sent" | "failed">("idle");
  const [errorMessage, setErrorMessage] = useState("");
  const request = useRef<{ detail: string; id: string } | null>(null);

  const upload = async () => {
    if (state !== "confirm") return;
    setState("uploading");
    setErrorMessage("");
    const trimmed = detail.trim();
    const message = (
      trimmed ? `${t("startup.feedbackPrefix")}\n${trimmed}` : t("startup.feedbackPrefix")
    ).slice(0, APP_FEEDBACK_LIMITS.message);
    if (request.current?.detail !== message) {
      request.current = { detail: message, id: crypto.randomUUID() };
    }
    try {
      const result = await submitFeedback({
        kind: "bug",
        message,
        includeContext: true,
        uiContext: {
          osVersion: osVersionFromUserAgent(window.navigator.userAgent),
          theme: document.documentElement.dataset.theme ?? "",
          locale: window.navigator.language ?? "",
        },
        clientRequestId: request.current.id,
        imageIds: [],
        includeLogs: true,
      });
      if (result.ok) {
        setState("sent");
      } else {
        setErrorMessage(result.message || t("startup.uploadFailed"));
        setState("failed");
      }
    } catch {
      setErrorMessage(t("startup.uploadFailed"));
      setState("failed");
    }
  };

  const disabled = state === "uploading" || state === "sent";
  const label = state === "sent" ? t("startup.uploadSent") : t("startup.uploadFeedback");

  return (
    <>
      {variant === "row" ? (
        <button
          type="button"
          className="setting-row disabled:opacity-50"
          disabled={disabled}
          onClick={() => setState("confirm")}
        >
          <span
            className={
              state === "sent"
                ? "bg-ok-soft text-ok grid h-8 w-8 shrink-0 place-items-center rounded-[10px]"
                : "bg-hover text-ink-2 grid h-8 w-8 shrink-0 place-items-center rounded-[10px]"
            }
            aria-hidden="true"
          >
            {state === "sent" ? (
              <Check size={16} strokeWidth={2.2} />
            ) : (
              <MessageSquare size={16} strokeWidth={1.95} />
            )}
          </span>
          <span className="min-w-0 flex-1">
            <span className="text-ink-1 block truncate text-[15px] font-medium">{label}</span>
            {state === "failed" && (
              <span role="status" className="text-danger mt-0.5 block text-[12px] leading-snug">
                {errorMessage || t("startup.uploadFailed")}
              </span>
            )}
          </span>
          {state !== "sent" && (
            <ChevronRight
              size={15}
              strokeWidth={2}
              className="text-ink-3 shrink-0"
              aria-hidden="true"
            />
          )}
        </button>
      ) : (
        <>
          <Button
            variant="ghost"
            icon={state === "sent" ? Check : MessageSquare}
            className="mt-2 min-h-11 rounded-full"
            disabled={disabled}
            onClick={() => setState("confirm")}
          >
            {label}
          </Button>
          {state === "sent" && (
            <p role="status" className="text-ok text-tau-meta mt-2">
              {t("startup.uploadSent")}
            </p>
          )}
          {state === "failed" && (
            <p role="status" className="text-danger text-tau-meta mt-2">
              {errorMessage || t("startup.uploadFailed")}
            </p>
          )}
        </>
      )}
      <MobileConfirmDialog
        open={state === "confirm" || state === "uploading"}
        loading={state === "uploading"}
        title={t("startup.uploadFeedback")}
        description={t("startup.uploadPrivacy")}
        confirmText={t("startup.confirmUpload")}
        onCancel={() => setState("idle")}
        onConfirm={upload}
      />
    </>
  );
}

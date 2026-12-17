import { aiErrorDetail, aiFailureKind, containsAiCredential } from "../../services/ai/diagnostics";
import type { workspaceT } from "./workspace.binding";

export type ChatErrorAction = "settings" | "retry" | "model";

export function describeChatError(
  error: { code: string; message: string },
  t: typeof workspaceT
): {
  title: string;
  detail: string;
  action?: ChatErrorAction;
} {
  const detail = containsAiCredential(error.message)
    ? t("error.privateHint")
    : aiErrorDetail(error.message);
  switch (aiFailureKind(error)) {
    case "auth":
      return { title: t("error.authTitle"), detail: t("error.authHint"), action: "settings" };
    case "balance":
      return { title: t("error.balanceTitle"), detail: t("error.balanceHint"), action: "model" };
    case "rate":
      return { title: t("error.rateTitle"), detail: t("error.rateHint"), action: "retry" };
    case "network":
      return { title: t("error.networkTitle"), detail: t("error.networkHint"), action: "retry" };
    case "timeout":
      return { title: t("error.timeoutTitle"), detail, action: "retry" };
    case "model":
      return { title: t("error.modelTitle"), detail, action: "model" };
    case "library":
      return { title: t("error.libraryTitle"), detail: t("error.libraryHint"), action: "retry" };
    case "address":
      return { title: t("error.providerTitle"), detail, action: "settings" };
    case "other":
      return { title: t("error.chatTitle"), detail, action: "retry" };
    default:
      return { title: t("error.providerTitle"), detail, action: "retry" };
  }
}

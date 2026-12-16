import { toast } from "@tau/ui";
import { getPlatformLabels } from "@/platform/i18n";
import type { LocalHtmlPreview } from "@tau/shared/host-services";
import type { AttachmentCopyAction } from "@/commands/contracts/library-storage";
import { appTranslator } from "@/app/i18n/messages";
import {
  openAttachmentCopy,
  prepareHtmlPreview,
  releaseHtmlPreview,
} from "@/commands/library-storage";
import { saveFileWithDialog } from "@/commands/extra";
import { remoteResourceToLocal } from "@/utils/resouce";
import { captureLibraryFiles } from "./library-files";

const t = appTranslator.t;

export async function previewLocalHtml(reference: string): Promise<LocalHtmlPreview> {
  try {
    const { context } = await captureLibraryFiles();
    const filename = await remoteResourceToLocal(reference, undefined, context);
    const preview = await prepareHtmlPreview(filename, context);
    return {
      ...preview,
      release: () => {
        void releaseHtmlPreview(preview.url).catch(() => console.warn("[html] 无法释放预览"));
      },
    };
  } catch (error) {
    const message = String(error);
    if (/RESOURCE_PENDING|OFFLINE|ERR_INTERNET_DISCONNECTED/.test(message))
      throw new Error(t("resource.pending"));
    if (/ENOENT|RESOURCE_ORIGINAL_UNAVAILABLE/.test(message))
      throw new Error(t("resource.missing"));
    if (message.includes("RESOURCE_INVALID_FORMAT")) throw new Error(t("resource.invalid"));
    throw new Error(t("resource.previewFailed"));
  }
}

interface CopyFeedback {
  success(message: string, action?: { label: string; onClick(): void }): void;
  error(message: string, action?: { label: string; onClick(): void }): void;
  confirm?(options: { title: string; description: string; confirmText: string }): Promise<boolean>;
}

const defaultFeedback: CopyFeedback = {
  success: (message, action) => toast.info(message, { action }),
  error: (message, action) => toast.error(message, { action }),
};

export async function openManagedCopy(
  reference: string,
  name: string,
  options: {
    action?: "open" | "reveal";
    current?: () => boolean;
    feedback?: CopyFeedback;
  } = {}
) {
  const { action = "open", current = () => true, feedback = defaultFeedback } = options;
  const { context, commands } = await captureLibraryFiles();
  const filename = await remoteResourceToLocal(reference, name, context);
  if (!current()) return;
  const open = async (intent: AttachmentCopyAction): Promise<void> => {
    try {
      const result = await openAttachmentCopy(filename, name, context, intent);
      if (typeof result !== "string" && "warning" in result) {
        const answer = (accept: boolean) =>
          open({ requestId: result.requestId, accept: accept && current() });
        if (!current()) return answer(false);
        const description = t(
          result.warning === "web" ? "resource.externalHtml" : "resource.externalUnknown"
        );
        const confirmText = t("resource.continue");
        if (feedback.confirm) {
          const accepted = await feedback.confirm({ title: result.name, description, confirmText });
          await answer(accepted);
        } else {
          toast.warning(`${result.name} · ${description}`, {
            action: { label: confirmText, onClick: () => answer(true) },
          });
        }
        return;
      }
      if (!current() || result === "cancelled") return;
      if (result === "expired") {
        feedback.error(t("resource.copyExpired"));
        return;
      }
      if (typeof result !== "string") {
        if (intent === "reveal") {
          await commands.showInFolder(result.path);
          if (current()) feedback.success(t("resource.copyRevealed"));
          return;
        }
        feedback.success(t("resource.copyOpened"), {
          label: getPlatformLabels().revealInFileManagerLabel,
          onClick: () =>
            void commands
              .showInFolder(result.path)
              .catch(() => toast.error(t("resource.revealFailed"))),
        });
        return;
      }
      feedback.error(t(result === "unsupported" ? "resource.copyBlocked" : "resource.copyFailed"), {
        label: t("resource.saveAs"),
        onClick: async () => {
          try {
            const data = await commands.readBinaryFile(filename);
            await saveFileWithDialog({
              defaultFileName: name.split(/[\\/]/).pop() || "attachment",
              data,
            });
          } catch {
            toast.error(t("resource.saveFailed"));
          }
        },
      });
    } catch (error) {
      if (current())
        feedback.error(
          t(
            String(error).includes("ENOSPC")
              ? "resource.space"
              : intent === "reveal"
                ? "resource.revealFailed"
                : "resource.copyFailed"
          )
        );
    }
  };
  await open(action);
}

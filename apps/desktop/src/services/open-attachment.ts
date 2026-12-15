import { toast } from "@tau/ui";
import { getPlatformLabels } from "@/platform/i18n";
import type { LocalHtmlPreview } from "@tau/shared/host-services";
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
}

const defaultFeedback: CopyFeedback = {
  success: (message, action) => toast.info(message, { action }),
  error: (message, action) => toast.error(message, { action }),
};

export async function openManagedCopy(
  reference: string,
  name: string,
  current = () => true,
  feedback: CopyFeedback = defaultFeedback
) {
  const { context, commands } = await captureLibraryFiles();
  const filename = await remoteResourceToLocal(reference, name, context);
  if (!current()) return;
  const open = async (notify: CopyFeedback) => {
    try {
      const result = await openAttachmentCopy(filename, name, context);
      if (notify === feedback && !current()) return;
      if (typeof result !== "string") {
        notify.success(t("resource.copyOpened"), {
          label: getPlatformLabels().revealInFileManagerLabel,
          onClick: () =>
            void commands
              .showInFolder(result.path)
              .catch(() => toast.error(t("resource.copyFailed"))),
        });
        return;
      }
      notify.error(t(result === "unsupported" ? "resource.copyBlocked" : "resource.copyFailed"), {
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
      if (notify !== feedback || current())
        notify.error(
          t(String(error).includes("ENOSPC") ? "resource.space" : "resource.copyFailed")
        );
    }
  };
  if (/\.html?$/i.test(name.trim())) {
    toast.warning(t("resource.externalHtml"), {
      action: { label: t("resource.continue"), onClick: () => open(defaultFeedback) },
    });
  } else await open(feedback);
}

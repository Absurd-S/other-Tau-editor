// 统一内容「分享与导出」面板（BottomSheet）：复制 Markdown / 分享 .md 文件 / 导出长图 / 复制纯文本。

import { useState } from "react";
import { Copy, FileCode2, Image as ImageIcon, Share2 } from "lucide-react";
import { BottomSheet } from "../../components/BottomSheet";
import { toast } from "../../components/toast";
import { useNavigator } from "../../router";
import * as tauri from "../../services/tauri";
import {
  buildExportFileName,
  isUnsupportedPlatformError,
  resolveExportContent,
  serializeContentMarkdown,
  serializeContentPlainText,
  triggerBrowserDownload,
  type ContentExportTarget,
} from "./exportContent";
import { useContentExportI18n } from "./i18n";
import { PublicShareSection } from "./PublicShareSection";

type ShareExportSheetProps = {
  open: boolean;
  target: ContentExportTarget | null;
  onClose: () => void;
};

export function ShareExportSheet({ open, target, onClose }: ShareExportSheetProps) {
  const { t } = useContentExportI18n();
  const navigator = useNavigator();
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const runAction = async (key: string, task: () => Promise<void>) => {
    if (!target || busyKey) return;
    setBusyKey(key);
    try {
      await task();
    } finally {
      setBusyKey(null);
    }
  };

  const handleCopyMarkdown = () =>
    void runAction("copy-md", async () => {
      try {
        const resolved = await resolveExportContent(target!);
        const markdown = serializeContentMarkdown(resolved.content, target?.title);
        if (!markdown) {
          toast.info(t("feedback.emptyContent"));
          return;
        }
        await window.navigator.clipboard.writeText(markdown);
        onClose();
        toast.success(t("feedback.copiedMd"));
      } catch {
        toast.warning(t("feedback.copyFailed"));
      }
    });

  const handleShareMarkdown = () =>
    void runAction("share-md", async () => {
      try {
        const resolved = await resolveExportContent(target!);
        const markdown = serializeContentMarkdown(resolved.content, target?.title);
        if (!markdown) {
          toast.info(t("feedback.emptyContent"));
          return;
        }
        const fileName = buildExportFileName(resolved.title, "md");
        try {
          await tauri.exportShareFile({
            fileName,
            mimeType: "text/markdown",
            title: resolved.title || fileName,
            text: markdown,
          });
          onClose();
        } catch (error) {
          if (isUnsupportedPlatformError(error)) {
            triggerBrowserDownload(
              new Blob([markdown], { type: "text/markdown;charset=utf-8" }),
              fileName
            );
            onClose();
            toast.success(t("feedback.downloaded"));
            return;
          }
          toast.error(t("feedback.shareFailed"));
        }
      } catch {
        toast.error(t("feedback.shareFailed"));
      }
    });

  const handleExportImage = () => {
    if (!target) return;
    onClose();
    navigator.push("contentImageExport", {
      contentId: target.contentId,
      title: target.title?.trim() || target.imageTitle?.trim() || "",
      updatedAt: target.updatedAt,
    });
  };

  const handleCopyPlainText = () =>
    void runAction("copy-text", async () => {
      try {
        const resolved = await resolveExportContent(target!);
        const text = serializeContentPlainText(resolved.content, target?.title);
        if (!text) {
          toast.info(t("feedback.emptyContent"));
          return;
        }
        await window.navigator.clipboard.writeText(text);
        onClose();
        toast.success(t("feedback.copiedText"));
      } catch {
        toast.warning(t("feedback.copyFailed"));
      }
    });

  const tiles = [
    {
      key: "copy-md",
      label: t("action.copyMd"),
      desc: t("action.copyMdDesc"),
      icon: <FileCode2 size={19} strokeWidth={2} />,
      toneClass: "bg-tag-2-soft text-tag-2",
      onClick: handleCopyMarkdown,
    },
    {
      key: "share-md",
      label: t("action.shareMd"),
      desc: t("action.shareMdDesc"),
      icon: <Share2 size={19} strokeWidth={2} />,
      toneClass: "bg-accent-soft text-accent-text",
      onClick: handleShareMarkdown,
    },
    {
      key: "export-image",
      label: t("action.exportImage"),
      desc: t("action.exportImageDesc"),
      icon: <ImageIcon size={19} strokeWidth={2} />,
      toneClass: "bg-tag-3-soft text-tag-3",
      onClick: handleExportImage,
    },
    {
      key: "copy-text",
      label: t("action.copyText"),
      desc: t("action.copyTextDesc"),
      icon: <Copy size={19} strokeWidth={2} />,
      toneClass: "bg-tag-1-soft text-tag-1",
      onClick: handleCopyPlainText,
    },
  ];

  return (
    <BottomSheet open={open} title={t("sheet.title")} onClose={onClose}>
      <p className="text-ink-3 -mt-2 mb-3.5 text-[12px]">{t("sheet.subtitle")}</p>
      {target?.publicShare ? <PublicShareSection open={open} target={target.publicShare} /> : null}
      {target?.publicShare ? (
        <p className="text-ink-3 mb-2 text-[11.5px] font-bold tracking-wide">
          {t("sheet.localSection")}
        </p>
      ) : null}
      <div className="grid grid-cols-2 gap-2.5 pb-1">
        {tiles.map(tile => (
          <button
            key={tile.key}
            type="button"
            disabled={busyKey !== null}
            onClick={tile.onClick}
            className="bg-page active:bg-hover flex flex-col items-start gap-2.5 rounded-[18px] p-3.5 text-left transition-transform active:scale-[0.97] disabled:opacity-50"
          >
            <span className={`grid h-10 w-10 place-items-center rounded-[13px] ${tile.toneClass}`}>
              {tile.icon}
            </span>
            <span className="min-w-0">
              <span className="text-ink-1 block text-[13.5px] font-extrabold">{tile.label}</span>
              <span className="text-ink-3 mt-0.5 block text-[11px] leading-snug">{tile.desc}</span>
            </span>
          </button>
        ))}
      </div>
    </BottomSheet>
  );
}

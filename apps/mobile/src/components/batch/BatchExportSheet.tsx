// 批量合并导出 Markdown 浮层：按列表顺序拼合所选卡片/文章最新正文，支持分享 .md 文件或复制全文。

import { useEffect, useRef, useState } from "react";
import { Copy, FileDown, Loader2 } from "lucide-react";
import { assertContentWriteContext } from "../../services/content-write-context";
import { buildBatchMarkdown } from "./batchExport";
import { BottomSheet } from "../BottomSheet";
import { toast } from "../toast";
import * as tauri from "../../services/tauri";
import {
  buildExportFileName,
  isUnsupportedPlatformError,
  triggerBrowserDownload,
} from "../../features/contentExport/exportContent";
import { useMobileBatchI18n } from "./i18n";

type BatchExportSheetProps = {
  open: boolean;
  database: string;
  items: readonly tauri.BatchItem[];
  fileBaseName: string;
  onClose: () => void;
};

export function BatchExportSheet({
  open,
  database,
  items,
  fileBaseName,
  onClose,
}: BatchExportSheetProps) {
  const { t, locale } = useMobileBatchI18n();
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<Awaited<ReturnType<typeof buildBatchMarkdown>>>(null);
  const [busyMode, setBusyMode] = useState<"share" | "copy" | null>(null);
  const [attempt, setAttempt] = useState(0);
  const controller = useRef<AbortController | null>(null);
  const markdown = result?.markdown ?? "";
  const count = result?.count ?? 0;
  const partial = Boolean(result?.failed || result?.empty);

  useEffect(() => {
    setResult(null);
    if (!open || !items.length) {
      setLoading(false);
      return;
    }
    const request = new AbortController();
    controller.current = request;
    setLoading(true);
    void buildBatchMarkdown(database, items, request.signal)
      .then(next => {
        if (!request.signal.aborted) setResult(next);
      })
      .catch(() => {
        if (!request.signal.aborted) setResult(null);
      })
      .finally(() => {
        if (!request.signal.aborted) setLoading(false);
      });
    return () => request.abort();
  }, [database, items, open, attempt]);

  const handleExport = async (mode: "share" | "copy") => {
    if (!result || !markdown || busyMode || loading || controller.current?.signal.aborted) return;
    setBusyMode(mode);
    try {
      assertContentWriteContext(result.context);
      if (mode === "copy") {
        await window.navigator.clipboard.writeText(markdown);
        toast({ type: "success", text: t("export.copied", { count }) });
      } else {
        const fileName = buildExportFileName(`${fileBaseName}-${count}`, "md");
        try {
          await tauri.exportShareFile({
            fileName,
            mimeType: "text/markdown",
            title: fileName,
            text: markdown,
          });
        } catch (error) {
          if (!isUnsupportedPlatformError(error)) throw error;
          assertContentWriteContext(result.context);
          triggerBrowserDownload(
            new Blob([markdown], { type: "text/markdown;charset=utf-8" }),
            fileName
          );
          toast({ type: "success", text: t("export.downloaded") });
        }
      }
      onClose();
    } catch {
      toast({ type: "error", text: t("export.failed") });
    } finally {
      setBusyMode(null);
    }
  };

  return (
    <BottomSheet
      open={open}
      title={t("export.title", { count: items.length.toLocaleString(locale) })}
      dismissible={!busyMode}
      onClosing={() => controller.current?.abort()}
      onClose={onClose}
    >
      <div className="space-y-3 pb-1">
        <div className="text-ink-3 px-0.5 text-[12px] font-bold">{t("export.previewLabel")}</div>

        {loading ? (
          <div className="bg-hover border-line-1 text-ink-3 flex h-[132px] items-center justify-center gap-2 rounded-[14px] border text-[12.5px]">
            <Loader2 size={16} className="animate-spin" />
            <span>{t("export.loading")}</span>
          </div>
        ) : !markdown ? (
          <div className="bg-hover border-line-1 text-ink-3 flex h-[100px] items-center justify-center rounded-[14px] border text-[12.5px]">
            {t(!result || result.failed ? "export.failed" : "export.empty")}
          </div>
        ) : (
          <pre className="bg-hover border-line-1 text-ink-2 max-h-[168px] overflow-y-auto rounded-[14px] border p-3 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap">
            {markdown.slice(0, 1200)}
            {markdown.length > 1200 ? "\n…" : ""}
          </pre>
        )}

        {partial && result ? (
          <p role="status" className="text-ink-2 text-[13px]">
            {t("export.summary", { count, empty: result.empty, failed: result.failed })}
          </p>
        ) : null}
        {!loading && (!result || result.failed > 0) ? (
          <button
            type="button"
            className="text-accent-text text-sm font-semibold"
            disabled={!!busyMode}
            onClick={() => setAttempt(value => value + 1)}
          >
            {t("export.retry")}
          </button>
        ) : null}
        <div className="space-y-2.5 pt-0.5">
          <button
            type="button"
            disabled={loading || !markdown || Boolean(busyMode)}
            onClick={() => void handleExport("share")}
            className="bg-accent text-ink-inverse active:bg-accent-hover shadow-lift flex h-11 w-full items-center justify-center gap-2 rounded-[14px] text-[14px] font-bold disabled:opacity-45"
          >
            {busyMode === "share" ? (
              <Loader2 size={16} className="animate-spin" />
            ) : (
              <FileDown size={17} />
            )}
            <span>{partial ? t("export.sharePartial", { count }) : t("export.shareFile")}</span>
          </button>

          <button
            type="button"
            disabled={loading || !markdown || Boolean(busyMode)}
            onClick={() => void handleExport("copy")}
            className="bg-surface border-line-1 text-ink-1 active:bg-hover flex h-11 w-full items-center justify-center gap-2 rounded-[14px] border text-[14px] font-bold disabled:opacity-45"
          >
            {busyMode === "copy" ? (
              <Loader2 size={16} className="animate-spin" />
            ) : (
              <Copy size={16} />
            )}
            <span>{partial ? t("export.copyPartial", { count }) : t("export.copyAll")}</span>
          </button>
        </div>
      </div>
    </BottomSheet>
  );
}

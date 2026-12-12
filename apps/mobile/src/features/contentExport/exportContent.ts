// 本地内容导出管线：Slate → Markdown / 纯文本、文件分享、Web 开发态降级下载与 PNG Base64 编码。

import type { Descendant } from "slate";
import { mobileMarkdown } from "../../services/editorMarkdown";
import * as tauri from "../../services/tauri";
import { richTextPlainText } from "../../utils/richTextText";

export interface ContentExportTarget {
  contentId: number;
  title?: string;
  /** 卡片等无独立标题的内容在长图导出时的可选默认标题（不影响 Markdown 正文拼接） */
  imageTitle?: string;
  /** 公开网页分享（share.taunote.app）的实体身份；缺省时仅展示本地导出 */
  publicShare?: { kind: tauri.PublicShareKind; id: number };
  /** 可选兜底正文；优先按 contentId 拉取最新已保存正文，避免导出过时快照 */
  content?: Descendant[];
  updatedAt?: number;
}

export async function resolveExportContent(target: ContentExportTarget): Promise<{
  content: Descendant[];
  title: string;
  updatedAt: number;
}> {
  if (target.contentId > 0) {
    try {
      const detail = await tauri.getContentDetail(target.contentId);
      const fallbackTitle =
        richTextPlainText(detail.content)
          .split("\n")
          .map(line => line.trim())
          .find(Boolean)
          ?.slice(0, 48) ?? "";
      return {
        content: detail.content,
        title: target.title?.trim() || fallbackTitle,
        updatedAt: target.updatedAt ?? detail.updateTime,
      };
    } catch {
      if (target.content) {
        const fallbackTitle =
          richTextPlainText(target.content)
            .split("\n")
            .map(line => line.trim())
            .find(Boolean)
            ?.slice(0, 48) ?? "";
        return {
          content: target.content,
          title: target.title?.trim() || fallbackTitle,
          updatedAt: target.updatedAt ?? Date.now(),
        };
      }
      throw new Error("CONTENT_EXPORT_LOAD_FAILED");
    }
  }
  const nodes = target.content ?? [];
  return {
    content: nodes,
    title: target.title?.trim() || "",
    updatedAt: target.updatedAt ?? Date.now(),
  };
}

export function serializeContentMarkdown(content: Descendant[], title?: string): string {
  const body = mobileMarkdown.getMarkdown(content).trim();
  const cleanTitle = title?.trim() ?? "";
  if (!cleanTitle) return body;
  const heading = `# ${cleanTitle}`;
  if (!body) return heading;
  if (body.startsWith(heading) || body.startsWith(`# ${cleanTitle}\n`)) {
    return body;
  }
  return `${heading}\n\n${body}`;
}

export function serializeContentPlainText(content: Descendant[], title?: string): string {
  const body = richTextPlainText(content).trim();
  const cleanTitle = title?.trim() ?? "";
  if (!cleanTitle) return body;
  if (!body) return cleanTitle;
  const firstLine = body.split("\n")[0]?.trim() ?? "";
  if (firstLine === cleanTitle) return body;
  return `${cleanTitle}\n\n${body}`;
}

export function buildExportFileName(title: string | undefined, ext: "md" | "png"): string {
  const raw = (title ?? "")
    .trim()
    .replace(/[/\\<>:"|?*\p{Cc}]+/gu, "")
    .replace(/\s+/g, "-");
  const base = raw.slice(0, 60).replace(/^[.-]+|[.-]+$/g, "") || "tau-note";
  return `${base}.${ext}`;
}

export function triggerBrowserDownload(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function blobToBase64(blob: Blob): Promise<string> {
  const dataUrl = await blobToDataUrl(blob);
  return dataUrl.slice(dataUrl.indexOf(",") + 1);
}

export function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error("EXPORT_READ_FAILED"));
    reader.onabort = () => reject(new Error("EXPORT_READ_ABORTED"));
    reader.readAsDataURL(blob);
  });
}

export function isUnsupportedPlatformError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return message.includes("EXPORT_UNSUPPORTED_PLATFORM");
}

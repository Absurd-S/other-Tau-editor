import { useEffect, useState } from "react";
import { resolveLocalMediaSource } from "../../../components/editor/localMedia";
import { getReadImagePreview, inlineImagePreview } from "../../../services/aiChat/networkTools";

export interface ReadImagePreviewMeta {
  previewId?: string;
  resourceUrl?: string;
  thumbDataUrl?: string;
  dataUrl?: string;
  mimeType?: string;
  byteLength?: number;
  path?: string;
  source?: string;
  modelName?: string;
}

/** 远程图片只使用内存缓存和轻缩略图，历史记录不会触发下载 */
export function useReadImagePreviewSrc(
  preview: ReadImagePreviewMeta | undefined,
  thumbnail = false
): string | null {
  const fallback =
    inlineImagePreview(preview?.thumbDataUrl) ?? inlineImagePreview(preview?.dataUrl);
  const cached = getReadImagePreview(preview?.previewId);
  const direct = thumbnail ? (fallback ?? cached) : (cached ?? fallback);
  const path = typeof preview?.resourceUrl === "string" ? preview.resourceUrl.trim() : "";
  // 历史元数据不可信，通用媒体解析器仅允许接收本机资源路径。
  const resourceUrl =
    preview?.source === "local-resource" && /^(?:~\/|\/(?![\/\\])|resources\/)/.test(path)
      ? path
      : undefined;
  const [resolved, setResolved] = useState<{ path: string; src: string } | null>(null);

  useEffect(() => {
    if (direct || !resourceUrl) {
      setResolved(null);
      return;
    }
    let active = true;
    resolveLocalMediaSource(resourceUrl, { thumbnail }).then(
      src => active && setResolved({ path: resourceUrl, src }),
      () => active && setResolved(null)
    );
    return () => {
      active = false;
    };
  }, [direct, resourceUrl, thumbnail]);

  return direct ?? (resolved && resolved.path === resourceUrl ? resolved.src : null);
}

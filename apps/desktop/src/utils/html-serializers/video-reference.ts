import { escapeHtml } from "@tau/shared/escape-html";
import { formatTimestamp, type VideoRefElement } from "@/editor-extensions/video-ref/types";

export function videoReferenceHtml(element: VideoRefElement) {
  const time = formatTimestamp(element.time);
  const label = escapeHtml(element.origin?.title ? `${element.origin.title} · ${time}` : time);
  const url = element.origin?.url;
  return url && /^https?:\/\//i.test(url) ? `<a href="${escapeHtml(url)}">${label}</a>` : label;
}

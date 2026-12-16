import { extname } from "node:path";

export const MAX_RESOURCE_READ_CHARS = 100 * 1024;
export { MAX_TOOL_READ_CHARS } from "@/types/vibe-learning";
export const LONG_READ_PREVIEW_LINES = 60;
export const LONG_READ_PREVIEW_CHARS = 3_000;

export function formatTimestamp(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins.toString().padStart(2, "0")}:${secs.toString().padStart(2, "0")}`;
}

export function isRemoteUrl(path: string): boolean {
  return path.startsWith("http://") || path.startsWith("https://");
}

export function getExtFromUrl(url: string): string {
  try {
    const urlObj = new URL(url);
    const pathname = urlObj.pathname;
    const ext = extname(pathname);
    return ext || "";
  } catch {
    return "";
  }
}

export function clampRange(
  start: number,
  end: number,
  max: number,
  maxChars = MAX_RESOURCE_READ_CHARS
): { start: number; end: number; truncated: boolean } {
  const validStart = Math.max(0, Math.min(Math.floor(start), max));
  const requestedEnd = Math.max(validStart, Math.min(Math.floor(end), max));
  const limitedEnd = Math.min(requestedEnd, validStart + maxChars);
  return {
    start: validStart,
    end: limitedEnd,
    truncated: limitedEnd < requestedEnd,
  };
}

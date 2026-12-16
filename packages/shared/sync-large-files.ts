import { isLegacyResourceUrl, storedFilePath } from "./resource-path.ts";

/**
 * 资源同步大文件阈值与按方向分类的跨端共享规则。
 *
 * 约定：
 * - `thresholdMB === 0` 表示不限制文件大小；缺省默认 50 MB。
 * - 「跳过上传」作用域为库级（resource_sync_blacklist），「跳过下载」作用域为本机（skip-downloads）。
 */

export const DEFAULT_LARGE_FILE_THRESHOLD_MB = 50;
export const LARGE_FILE_THRESHOLD_PRESETS_MB = [20, 50, 100, 200, 0] as const;

const BYTES_PER_MIB = 1024 * 1024;

export type ResourceDirection = "upload" | "download";

export interface LargeFileCandidate {
  label?: string;
  name: string;
  direction: ResourceDirection;
  size: number;
}

/** 两种同步方式用同一托管文件名保存排除选择，授权只认不可变资源身份。 */
export function pendingReplicaUploads(
  pending: readonly { id: string; size: number; label?: string }[] | undefined,
  exclusions: readonly { fileName: string }[],
  thresholdMB: number
): LargeFileCandidate[] {
  const excluded = new Set(exclusions.map(item => item.fileName));
  return (pending ?? []).flatMap(({ id, size, label }) => {
    const name = `tau-blob-${id}.bin`;
    return excluded.has(name) || !isLargeResourceFile(size, thresholdMB)
      ? []
      : [{ name, label, size, direction: "upload" as const }];
  });
}

export function managedUploadId(name: string): string | undefined {
  return /^tau-blob-([a-f0-9]{64})\.bin$/.exec(name)?.[1];
}

export interface ResourceSyncPlan {
  thresholdMB: number;
  normalUploadCount: number;
  normalDownloadCount: number;
  normalTotalBytes: number;
  largePending: LargeFileCandidate[];
}

export function normalizeLargeFileThresholdMB(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return DEFAULT_LARGE_FILE_THRESHOLD_MB;
  }
  return Math.round(value);
}

export function largeFileThresholdBytes(thresholdMB: unknown): number | null {
  const normalized = normalizeLargeFileThresholdMB(thresholdMB);
  if (normalized === 0) return null;
  return normalized * BYTES_PER_MIB;
}

export function isLargeResourceFile(
  sizeBytes: number | null | undefined,
  thresholdMB: unknown
): boolean {
  const limit = largeFileThresholdBytes(thresholdMB);
  if (limit === null) return false;
  if (typeof sizeBytes !== "number" || !Number.isFinite(sizeBytes) || sizeBytes <= 0) {
    return false;
  }
  return sizeBytes > limit;
}

export interface ClassifyResourceInput<T extends LargeFileCandidate> {
  candidates: readonly T[];
  thresholdMB: unknown;
  /** 库级排除（跳过上传，且另一端不再当作待下载资源） */
  uploadBlacklist: ReadonlySet<string>;
  /** 本机排除（仅跳过下载，不影响其他设备） */
  localSkipDownloads: ReadonlySet<string>;
  /** 本轮显式放行的大文件名集合 */
  approvedLargeFiles?: ReadonlySet<string>;
}

export interface ClassifyResourceResult<T extends LargeFileCandidate> {
  normal: T[];
  approvedLarge: T[];
  undecidedLarge: T[];
  excluded: T[];
}

export type MissingResourceReason =
  | "present"
  | "upload-excluded"
  | "download-skipped"
  | "not-downloaded"
  | "missing";

export interface MissingResourceInfo {
  fileName: string;
  reason: MissingResourceReason;
  fileSize?: number | null;
  canDownload: boolean;
}

/**
 * 将托管引用和旧资源地址映射到覆盖同步的文件名。
 * 非托管资源（公网链接、data/blob、协作资源、嵌套子目录或非法路径）返回 null。
 */
export function extractManagedResourceFileName(source: string | null | undefined): string | null {
  if (!source) return null;
  const trimmed = source.trim();
  if (!trimmed) return null;
  const managed = /^tau-resource:([a-f0-9]{64})$/.exec(trimmed);
  if (managed) return `tau-blob-${managed[1]}.bin`;
  if (trimmed.startsWith("tau-resource:")) return null;
  if (/^(data:|blob:|collab-resource:|asset:|tauri:)/i.test(trimmed)) return null;

  const legacy = isLegacyResourceUrl(trimmed);
  let normalized = trimmed.replace(/^~\.editor(?=[\\/])/, "~/.editor").replace(/\\/g, "/");
  if (/^https?:\/\//i.test(normalized)) {
    const localMatch = /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):24678\/([^?#]+)/i.exec(
      normalized
    );
    if (!localMatch) return null;
    normalized = localMatch[1];
  } else if (/^file:\/\//i.test(normalized)) {
    normalized = normalized.replace(/^file:\/\//i, "").split(/[?#]/)[0];
  } else if (legacy) {
    try {
      normalized = storedFilePath(normalized)?.replace(/\\/g, "/") ?? "";
    } catch {
      return null;
    }
  } else {
    normalized = normalized.split(/[?#]/)[0];
  }

  const marker = normalized.match(/(?:^|\/)resources\/([^/]+)$/);
  if (!marker) return null;
  let candidate = marker[1];
  try {
    if (!legacy) candidate = decodeURIComponent(candidate);
  } catch {
    return null;
  }
  if (
    !candidate ||
    candidate === "." ||
    candidate === ".." ||
    candidate.includes("/") ||
    candidate.includes("\\") ||
    candidate.includes("\0")
  ) {
    return null;
  }
  return candidate;
}

export function classifyResourceCandidates<T extends LargeFileCandidate>({
  candidates,
  thresholdMB,
  uploadBlacklist,
  localSkipDownloads,
  approvedLargeFiles,
}: ClassifyResourceInput<T>): ClassifyResourceResult<T> {
  const normal: T[] = [];
  const approvedLarge: T[] = [];
  const undecidedLarge: T[] = [];
  const excluded: T[] = [];

  for (const item of candidates) {
    if (uploadBlacklist.has(item.name)) {
      excluded.push(item);
      continue;
    }
    if (item.direction === "download" && localSkipDownloads.has(item.name)) {
      excluded.push(item);
      continue;
    }
    if (isLargeResourceFile(item.size, thresholdMB)) {
      if (approvedLargeFiles?.has(item.name)) {
        approvedLarge.push(item);
      } else {
        undecidedLarge.push(item);
      }
      continue;
    }
    normal.push(item);
  }

  return { normal, approvedLarge, undecidedLarge, excluded };
}

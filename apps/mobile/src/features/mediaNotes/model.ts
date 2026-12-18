import { mediaT } from "./i18n";
import type { AudioRef, JsonValue, VideoRef } from "@tau/plugins";
import type {
  MediaNoteDetailResponse,
  MediaNoteEntry,
  MediaNoteKind,
  MediaWatchStatus,
} from "../../services/mediaNotes";

const VIDEO_RESERVED_META_KEYS = new Set(["type", "title", "thumbnail", "providerName"]);
const AUDIO_RESERVED_META_KEYS = new Set(["type", "title", "cover", "providerName"]);
const HOST_VIDEO_TYPES = new Set(["local", "remote"]);
const HOST_AUDIO_TYPES = new Set(["local", "remote", "recording"]);

export function extractPluginProviderId(
  kind: MediaNoteKind,
  metaInfo: Record<string, unknown> | null | undefined
): string | null {
  const typ = typeof metaInfo?.type === "string" ? metaInfo.type.trim() : "";
  if (!typ) return null;
  const hostTypes = kind === "video" ? HOST_VIDEO_TYPES : HOST_AUDIO_TYPES;
  return hostTypes.has(typ) ? null : typ;
}

export function extractPluginRef(
  kind: MediaNoteKind,
  metaInfo: Record<string, unknown> | null | undefined
): Record<string, JsonValue> {
  if (!metaInfo) return {};
  const reserved = kind === "video" ? VIDEO_RESERVED_META_KEYS : AUDIO_RESERVED_META_KEYS;
  const out: Record<string, JsonValue> = {};
  for (const [key, value] of Object.entries(metaInfo)) {
    if (!reserved.has(key) && value !== undefined) {
      out[key] = value as JsonValue;
    }
  }
  return out;
}

export function buildMobilePluginVideoMeta(
  providerId: string,
  ref: VideoRef,
  title?: string,
  thumbnail?: string
): Record<string, unknown> {
  return {
    ...extractPluginRef("video", ref as Record<string, unknown>),
    type: providerId,
    ...(title ? { title } : {}),
    ...(thumbnail ? { thumbnail } : {}),
  };
}

export function buildMobilePluginAudioMeta(
  providerId: string,
  ref: AudioRef,
  title?: string,
  cover?: string
): Record<string, unknown> {
  return {
    ...extractPluginRef("audio", ref as Record<string, unknown>),
    type: providerId,
    ...(title ? { title } : {}),
    ...(cover ? { cover } : {}),
  };
}

export type MediaKindFilter = "all" | MediaNoteKind;
export type MediaStatusFilter = "all" | MediaWatchStatus;
export type MediaViewMode = "grid" | "list";

export interface MediaFilterState {
  kind: MediaKindFilter;
  status: MediaStatusFilter;
  tag: string;
  query: string;
}

export interface MediaTagNode {
  name: string;
  path: string;
  count: number;
  children: MediaTagNode[];
}

export const DEFAULT_MEDIA_FILTER: MediaFilterState = {
  kind: "all",
  status: "all",
  tag: "",
  query: "",
};

const COVER_GRADIENTS = [
  "linear-gradient(135deg, #4b5d67 0%, #7d5a50 55%, #b4846c 100%)",
  "linear-gradient(135deg, #3c5a72 0%, #5c7d99 55%, #8fa8bc 100%)",
  "linear-gradient(135deg, #60745d 0%, #7d8f69 55%, #a89f78 100%)",
  "linear-gradient(135deg, #6d5f83 0%, #8a7aa6 55%, #b69ec2 100%)",
  "linear-gradient(135deg, #7c5c48 0%, #a38c4d 55%, #c8b077 100%)",
  "linear-gradient(135deg, #7a4f4a 0%, #b06a5e 55%, #cf9588 100%)",
] as const;

/** 无图封面用稳定 id 派生的柔和渐变兜底 */
export function coverGradientForKey(key: string): string {
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) {
    hash = (hash * 31 + key.charCodeAt(i)) | 0;
  }
  return COVER_GRADIENTS[Math.abs(hash) % COVER_GRADIENTS.length];
}

export function watchStatusLabel(status: MediaWatchStatus, kind: MediaNoteKind = "video"): string {
  const isAudio = kind === "audio";
  switch (status) {
    case "unwatched":
      return isAudio ? mediaT("unlistened") : mediaT("unwatched");
    case "watching":
      return isAudio ? mediaT("listening") : mediaT("watching");
    case "done":
      return isAudio ? mediaT("listened") : mediaT("watched");
    case "archived":
      return mediaT("archived");
  }
}

export function formatMediaDuration(ms: number | null | undefined): string {
  if (!ms || ms <= 0 || !Number.isFinite(ms)) return "00:00";
  const totalSec = Math.floor(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const mm = String(m).padStart(2, "0");
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function mediaProgressRatio(
  entry: Pick<MediaNoteEntry, "lastPositionMs" | "durationMs">
): number {
  if (!entry.durationMs || entry.durationMs <= 0) return 0;
  return Math.max(0, Math.min(1, entry.lastPositionMs / entry.durationMs));
}

export function matchesTagPrefix(tags: readonly string[], prefix: string): boolean {
  if (!prefix) return true;
  return tags.some(tag => tag === prefix || tag.startsWith(`${prefix}/`));
}

export function buildMediaTagTree(items: readonly MediaNoteEntry[]): MediaTagNode[] {
  interface MutableNode {
    name: string;
    path: string;
    count: number;
    children: Map<string, MutableNode>;
  }
  const root = new Map<string, MutableNode>();

  const ensurePath = (rawPath: string, seen: Set<string>) => {
    const parts = rawPath.split("/").filter(Boolean);
    let cur = root;
    let acc = "";
    for (const seg of parts) {
      acc = acc ? `${acc}/${seg}` : seg;
      let node = cur.get(seg);
      if (!node) {
        node = { name: seg, path: acc, count: 0, children: new Map() };
        cur.set(seg, node);
      }
      if (!seen.has(acc)) {
        node.count += 1;
        seen.add(acc);
      }
      cur = node.children;
    }
  };

  for (const item of items) {
    if (item.watchStatus === "archived") continue;
    const seen = new Set<string>();
    for (const tag of item.tags) {
      ensurePath(tag, seen);
    }
  }

  const freeze = (map: Map<string, MutableNode>): MediaTagNode[] =>
    Array.from(map.values())
      .sort((a, b) => a.name.localeCompare(b.name, "zh-CN"))
      .map(node => ({
        name: node.name,
        path: node.path,
        count: node.count,
        children: freeze(node.children),
      }));

  return freeze(root);
}

export function filterMediaNotes(
  items: readonly MediaNoteEntry[],
  filter: MediaFilterState
): MediaNoteEntry[] {
  const q = filter.query.trim().toLowerCase();
  return items.filter(item => {
    if (filter.status === "all") {
      if (item.watchStatus === "archived") return false;
    } else if (item.watchStatus !== filter.status) {
      return false;
    }
    if (filter.kind !== "all" && item.kind !== filter.kind) return false;
    if (filter.tag && !matchesTagPrefix(item.tags, filter.tag)) return false;
    if (q) {
      const hay = [
        item.title,
        item.author,
        item.venue,
        item.memo,
        item.sourceLabel,
        item.tags.join(" "),
        item.linkedProjects.map(p => p.title).join(" "),
      ]
        .join(" ")
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

export function currentChapters(detail?: MediaNoteDetailResponse) {
  const insights = detail?.insights;
  if (
    !detail ||
    insights?.version !== 2 ||
    !Array.isArray(insights.chapters) ||
    !detail.transcriptSegments.length
  )
    return [];
  // 与桌面端相同，章节指纹仅取句首毫秒与文本。
  let hash = 0x811c9dc5;
  for (const segment of detail.transcriptSegments) {
    const line = String(segment.start) + "\t" + segment.text + "\n";
    for (let i = 0; i < line.length; i++) hash = Math.imul(hash ^ line.charCodeAt(i), 0x01000193);
  }
  return insights.transcriptHash === (hash >>> 0).toString(16)
    ? insights.chapters.filter(
        ch => ch && Number.isSafeInteger(ch.start) && ch.start >= 0 && typeof ch.title === "string"
      )
    : [];
}

import type { ContentEditState } from "@/commands/content";
import type { ContentSnapshot, RangeCandidate, SerializedSelection } from "./types";

const MAX_SNAPSHOTS = 100;
const MAX_SNAPSHOT_BYTES = 32 * 1024 * 1024;

interface SnapshotEntry {
  snapshot: ContentSnapshot;
  owners: Set<string>;
  matches: Set<string>;
  bytes: number;
}

const snapshots = new Map<string, SnapshotEntry>();
// 每个对话只保护最近一次显式续读的快照，普通首读不会逐份锁住长文。
const continued = new Map<string, string>();
const matchRanges = new Map<string, { snapshotId: string; start: number; end: number }>();
let snapshotBytes = 0;
let snapshotStateBytes = 0;
let snapshotReuses = 0;
let snapshotEvictions = 0;
let snapshotReleases = 0;
let snapshotMisses = 0;

export function snapshotMemoryUsage() {
  return {
    snapshotCount: snapshots.size,
    snapshotBytes,
    snapshotStateBytes,
    snapshotReuses,
    snapshotEvictions,
    snapshotReleases,
    snapshotMisses,
  };
}

// 只在入缓存时估算一次，遍历内容树、Markdown 和位置索引，不序列化整篇正文。
function estimateBytes(value: unknown, seen = new WeakSet<object>()): number {
  if (typeof value === "string") return 16 + value.length * 2;
  if (!value || typeof value !== "object") return 8;
  if (seen.has(value)) return 0;
  seen.add(value);
  if (ArrayBuffer.isView(value)) return value.buffer.byteLength;
  let bytes = 32;
  if (Array.isArray(value)) {
    for (const item of value) bytes += estimateBytes(item, seen);
  } else {
    for (const item of Object.values(value)) bytes += 8 + estimateBytes(item, seen);
  }
  return bytes;
}

function removeSnapshot(id: string, entry: SnapshotEntry) {
  snapshots.delete(id);
  snapshotBytes -= entry.bytes;
  snapshotStateBytes -= entry.snapshot.editState?.state.byteLength ?? 0;
  for (const key of entry.owners) if (continued.get(key) === id) continued.delete(key);
  for (const matchId of entry.matches) matchRanges.delete(matchId);
}

let isActive: (key: string) => boolean = () => false;
export function registerSnapshotActivity(check: (key: string) => boolean) {
  isActive = check;
}

function trimSnapshots() {
  if (snapshots.size <= MAX_SNAPSHOTS && snapshotBytes <= MAX_SNAPSHOT_BYTES) return;
  // 至少保留刚读出的正文和各活跃对话最近使用的版本，单篇超预算也能续页和提交。
  const latest = new Map<string, string>();
  let newest: string | undefined;
  for (const [id, entry] of snapshots) {
    newest = id;
    for (const owner of entry.owners) latest.set(owner, id);
  }
  const keep = new Set([newest]);
  for (const [key, id] of latest) {
    if (!isActive(key)) continue;
    keep.add(id);
    const page = continued.get(key);
    if (page) keep.add(page);
  }
  for (const [id, entry] of snapshots) {
    if (snapshots.size <= MAX_SNAPSHOTS && snapshotBytes <= MAX_SNAPSHOT_BYTES) break;
    if (keep.has(id)) continue;
    removeSnapshot(id, entry);
    snapshotEvictions++;
  }
}

export function retainSnapshot(
  snapshot: ContentSnapshot,
  conversationKey?: string,
  continuing = false
) {
  const entry = snapshots.get(snapshot.id);
  if (!entry) return;
  if (conversationKey) {
    entry.owners.add(conversationKey);
    if (continuing) continued.set(conversationKey, snapshot.id);
  }
  snapshots.delete(snapshot.id);
  snapshots.set(snapshot.id, entry);
}

export function putSnapshot(snapshot: ContentSnapshot, conversationKey?: string) {
  if (snapshots.has(snapshot.id)) return retainSnapshot(snapshot, conversationKey);
  const bytes = estimateBytes(snapshot);
  snapshots.set(snapshot.id, {
    snapshot,
    bytes,
    matches: new Set(),
    owners: new Set(conversationKey ? [conversationKey] : []),
  });
  snapshotBytes += bytes;
  snapshotStateBytes += snapshot.editState?.state.byteLength ?? 0;
  trimSnapshots();
}

export function reuseEditSnapshot(
  databaseName: string,
  contentId: number,
  state: ContentEditState,
  selection: SerializedSelection | undefined,
  conversationKey?: string
) {
  for (const { snapshot, owners } of snapshots.values()) {
    if (Boolean(owners.size) !== Boolean(conversationKey)) continue;
    const edit = snapshot.editState;
    if (
      !edit ||
      edit.databaseName !== databaseName ||
      edit.contentId !== contentId ||
      snapshot.revision !== state.revision ||
      edit.identity.documentId !== state.identity.documentId ||
      edit.identity.epoch !== state.identity.epoch ||
      edit.identity.baselineId !== state.identity.baselineId ||
      edit.state.byteLength !== state.state.byteLength ||
      JSON.stringify(edit.selection) !== JSON.stringify(selection)
    )
      continue;
    // 同步库的 revision 只反映本机版本，合并远端后的实际状态也必须一致。
    let offset = 0;
    while (offset < edit.state.length && edit.state[offset] === state.state[offset]) offset++;
    if (offset !== edit.state.length) continue;
    retainSnapshot(snapshot, conversationKey);
    snapshotReuses++;
    return snapshot;
  }
  return null;
}

export function getSnapshot(snapshotId: string) {
  const entry = snapshots.get(snapshotId);
  if (!entry) snapshotMisses++;
  return entry?.snapshot ?? null;
}

export function releaseConversationSnapshots(key: string) {
  if (isActive(key)) return;
  continued.delete(key);
  const previousBytes = snapshotBytes;
  let released = 0;
  for (const [id, entry] of snapshots) {
    if (!entry.owners.delete(key) || entry.owners.size) continue;
    removeSnapshot(id, entry);
    released++;
  }
  if (released) {
    snapshotReleases += released;
    console.info("[content-snapshot] 对话释放快照", {
      released,
      releasedBytes: previousBytes - snapshotBytes,
      ...snapshotMemoryUsage(),
    });
  }
}

export function invalidateContentSnapshots(databaseName: string, contentId: number) {
  for (const [id, entry] of snapshots) {
    const edit = entry.snapshot.editState;
    if (edit?.databaseName === databaseName && edit.contentId === contentId)
      removeSnapshot(id, entry);
  }
}

export const registerRangeCandidates = (candidates: RangeCandidate[]) => {
  for (const candidate of candidates) {
    const entry = snapshots.get(candidate.snapshotId);
    if (!entry || entry.matches.has(candidate.matchId)) continue;
    entry.matches.add(candidate.matchId);
    const bytes = 96 + candidate.matchId.length * 2;
    snapshotBytes += bytes;
    entry.bytes += bytes;
    matchRanges.set(candidate.matchId, {
      snapshotId: candidate.snapshotId,
      start: candidate.start,
      end: candidate.end,
    });
  }
  trimSnapshots();
};

export const getRangeByMatchId = (matchId: string) => {
  return matchRanges.get(matchId) || null;
};

import { cacheRecoverySourceKey, type CollaborationSession } from "@tau/collaboration";

const views = new Map<string, Set<symbol>>();

export function registerCacheDraftView(info: CollaborationSession) {
  const key = cacheRecoverySourceKey(info),
    token = Symbol();
  const entries = views.get(key) ?? new Set<symbol>();
  entries.add(token);
  views.set(key, entries);
  return () => {
    entries.delete(token);
    if (!entries.size && views.get(key) === entries) views.delete(key);
  };
}

export function hasCacheDraftViews(info: CollaborationSession): boolean {
  return Boolean(views.get(cacheRecoverySourceKey(info))?.size);
}

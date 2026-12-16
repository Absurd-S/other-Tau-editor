import { create } from "zustand";
import { localContentCommands } from "@/commands/contracts/collaboration";
import { withModule } from "@/commands/module-init";
import { on } from "@/electron";
import type {
  ContentSessionSnapshot,
  ContentSessionTarget,
  SourceBinding,
} from "@tau/collaboration";

export const contentSessionKey = (databaseName: string, contentId: number) =>
  `${databaseName}:${contentId}`;
const useContentSessionStore = create<{
  entries: Record<string, ContentSessionSnapshot>;
  revisions: Record<string, number>;
  connections: Record<string, number>;
}>(() => ({ entries: {}, revisions: {}, connections: {} }));
const pending = new Map<string, Promise<ContentSessionSnapshot>>();
let initialized = false;
let bindings = new Map<string, string>();

function invalidate(keys: Iterable<string>, remove: boolean) {
  const affected = new Set(keys);
  if (!affected.size) return;
  const { entries, revisions } = useContentSessionStore.getState();
  const nextEntries = remove ? { ...entries } : entries;
  const nextRevisions = { ...revisions };
  for (const key of affected) {
    pending.delete(key);
    if (remove) delete nextEntries[key];
    nextRevisions[key] = (revisions[key] ?? 0) + 1;
  }
  useContentSessionStore.setState({ entries: nextEntries, revisions: nextRevisions });
}

export function initializeContentSessions() {
  if (initialized) return;
  initialized = true;
  on(
    "collaboration:state",
    (_event, state: { sessions: { id: string; status: string; source?: SourceBinding }[] }) => {
      const next = new Map<string, string>();
      for (const { id, status, source } of state.sessions) {
        if (!source) continue;
        next.set(
          contentSessionKey(source.databaseName, source.contentId),
          JSON.stringify([
            id,
            status,
            source.contentCreatedAt,
            source.librarySourceId,
            source.contentDocumentId,
          ])
        );
      }
      const changed = [...new Set([...bindings.keys(), ...next.keys()])].filter(
        key => bindings.get(key) !== next.get(key)
      );
      bindings = next;
      invalidate(changed, false);
    }
  );
  on("collaboration:removed", (_event, { documentId }: { documentId: string }) => {
    const { entries } = useContentSessionStore.getState();
    invalidate(
      Object.keys(entries).filter(key => entries[key].documentId === documentId),
      true
    );
  });
  on("database:sync-reconnected", (_event, { databaseName }: { databaseName: string }) => {
    const prefix = `${databaseName}:`;
    for (const key of pending.keys()) {
      if (key.startsWith(prefix)) pending.delete(key);
    }
    useContentSessionStore.setState(({ entries, connections }) => ({
      entries: Object.fromEntries(
        Object.entries(entries).filter(
          ([key, entry]) => !key.startsWith(prefix) || entry.mode !== "local"
        )
      ),
      connections: { ...connections, [databaseName]: (connections[databaseName] ?? 0) + 1 },
    }));
  });
  on(
    "collaboration:content",
    (_event, payload: { documentId: string; source?: SourceBinding; title: string }) => {
      if (!payload.source) return;
      const key = contentSessionKey(payload.source.databaseName, payload.source.contentId);
      const entry = useContentSessionStore.getState().entries[key];
      if (entry?.documentId === payload.documentId && entry.title !== payload.title)
        useContentSessionStore.setState(state => ({
          entries: { ...state.entries, [key]: { ...entry, title: payload.title } },
        }));
    }
  );
}

export async function openContentSession(databaseName: string, target: ContentSessionTarget) {
  initializeContentSessions();
  const key = contentSessionKey(databaseName, target.contentId);
  let request = pending.get(key);
  if (!request) {
    request = withModule("local-content", () => localContentCommands.openContent.call(target))
      .then(snapshot => {
        if (pending.get(key) !== request) return snapshot;
        useContentSessionStore.setState(state => {
          const previous = state.entries[key];
          if (
            previous?.documentId === snapshot.documentId &&
            previous.mode === snapshot.mode &&
            previous.title === snapshot.title &&
            previous.frozen === snapshot.frozen
          )
            return state;
          return {
            entries: {
              ...state.entries,
              [key]: snapshot,
            },
          };
        });
        return snapshot;
      })
      .finally(() => {
        if (pending.get(key) === request) pending.delete(key);
      });
    pending.set(key, request);
  }
  return request;
}

export default useContentSessionStore;

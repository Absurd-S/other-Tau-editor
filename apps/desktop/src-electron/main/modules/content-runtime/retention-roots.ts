import type Database from "better-sqlite3";
import {
  readContentCacheRoots as readRoots,
  readContentCacheDocument,
} from "@tau/database-replication/main/content-cache-roots";
import type { CollaborationLocalStore } from "../collaboration/local-store";
import type { RuntimeSession } from "../collaboration/types";

export function readContentCacheRoots(
  store: CollaborationLocalStore,
  active: Iterable<RuntimeSession>,
  main?: Database.Database
) {
  return readRoots(
    { db: store.db, history: store.history, load: id => readContentCacheDocument(store.db, id) },
    Array.from(active, session => ({
      doc: session.doc,
      complete: !session.cacheWriteFailed && !session.drainingViews?.size,
    })),
    main
  );
}

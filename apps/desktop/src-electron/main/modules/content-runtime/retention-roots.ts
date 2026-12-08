import { readContentCacheRoots as readRoots } from "@tau/database-replication/main/content-cache-roots";
import type { CollaborationLocalStore } from "../collaboration/local-store";
import type { RuntimeSession } from "../collaboration/types";

export function readContentCacheRoots(
  store: CollaborationLocalStore,
  active: Iterable<RuntimeSession>
) {
  return readRoots(
    store,
    Array.from(active, session => ({
      doc: session.doc,
      complete: !session.cacheWriteFailed && !session.drainingViews?.size,
    }))
  );
}

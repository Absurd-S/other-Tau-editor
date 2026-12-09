import { readLocalContentRetentionRoots, getLocalContentRuntime } from "./composition";
import collaboration from "../collaboration";
import type { ReplicaRootContributor } from "@tau/database-replication/retention-roots";

export function desktopContentRetention(name: string): ReplicaRootContributor {
  return {
    facts(main, handler) {
      if (handler !== "history-payload@1") return { complete: false, identities: [] };
      try {
        const local = readLocalContentRetentionRoots(name, main).histories,
          shared = collaboration.retentionRoots(name, main).histories;
        return {
          complete: local.complete && shared.complete,
          identities: [...local.identities, ...shared.identities],
        };
      } catch {
        return { complete: false, identities: [] };
      }
    },
    read() {
      const local = readLocalContentRetentionRoots(name),
        shared = collaboration.retentionRoots(name);
      return {
        complete: local.complete && shared.complete,
        roots: [...local.roots, ...shared.roots],
      };
    },
  };
}

export async function prepareDesktopContentRetention(name: string) {
  getLocalContentRuntime(name);
  await collaboration.forLibrary(name);
}

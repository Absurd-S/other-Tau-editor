import { readLocalContentRetentionRoots, getLocalContentRuntime } from "./composition";
import collaboration from "../collaboration";
import type { ReplicaRootContributor } from "@tau/database-replication/retention-roots";

export function desktopContentRetention(name: string): ReplicaRootContributor {
  return {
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

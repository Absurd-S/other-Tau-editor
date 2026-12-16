import { bytesHash } from "@tau/database-replication/transport";
import type { ReplicaDriver } from "@tau/database-replication/driver";
import {
  recoverMainReplicaProfile,
  recoverMainReplicaProfilePath,
  type ProfileAnchor,
} from "@tau/database-replication/main/profile-material";
import { mainReplicaStoreOptions } from "@tau/database-replication/main/storage";
import { ReplicaStore } from "@tau/database-replication/store";
import SCHEMA_REVISION from "@tau/db-schema/schema/main-version.json";
import { mobileReplicaCodecs } from "../replica-codecs";
import { mobileContentReplicaProjection } from "../replica-content-projection";
import type { MobileCaptureScope } from "../replica-capture";

export async function previewMobileRepairSnapshot(
  driver: ReplicaDriver,
  scope: MobileCaptureScope,
  anchor: ProfileAnchor
) {
  const configuration = { source: anchor.sourceId, epoch: anchor.epoch, actor: anchor.actor };
  let store: ReplicaStore | undefined;
  try {
    if (
      driver.db
        .prepare(
          "SELECT 1 FROM replica_capture_batches UNION ALL SELECT 1 FROM replica_capture_parts LIMIT 1"
        )
        .get()
    )
      throw new Error("REPLICA_REPAIR_CAPTURE_PENDING");
    const hash = scope.configuration.profileHash;
    const profile = await recoverMainReplicaProfile(driver.db, hash);
    const history = await recoverMainReplicaProfilePath(
      driver.db,
      anchor,
      profile,
      SCHEMA_REVISION
    );
    if (
      !profile.definition ||
      driver.db.prepare("SELECT profile_hash FROM replica_state WHERE id='main'").pluck().get() !==
        hash
    )
      throw new Error("REPLICA_PROFILE_CHANGED");
    const policies = profile.definition.policies;
    store = await ReplicaStore.open(
      driver,
      configuration,
      policies,
      undefined,
      undefined,
      mobileReplicaCodecs,
      {
        ...mainReplicaStoreOptions(policies, { content: mobileContentReplicaProjection }),
        initialization: "resume",
        diagnosticRole: "candidate",
        resolvePreviousProfiles: async (_, actual) => {
          if (actual.hash !== hash) throw new Error("REPLICA_PROFILE_CHANGED");
          return history.previousProfiles;
        },
      }
    );
    const { changes } = store.previewFactRepair();
    return { changes: changes.toString("base64"), digest: bytesHash(changes) };
  } finally {
    if (store) store.close();
    else if (driver.db.open) driver.close();
  }
}

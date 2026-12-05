import { Buffer } from "@tau/database-replication/bytes";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { standaloneImage } from "@tau/database-replication/physical";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { ReplicaStore } from "@tau/database-replication/store";
import { bytesHash } from "@tau/database-replication/transport";
import {
  recoverMainReplicaProfile,
  recoverMainReplicaProfilePath,
  rememberMainReplicaProfileStep,
} from "@tau/database-replication/main/profile-material";
import {
  mainReplicaCaptureTables,
  mainReplicaStoreOptions,
} from "@tau/database-replication/main/storage";
import {
  compileReplicationProfile,
  replicaMetadataPolicies,
  REPLICA_METADATA,
} from "@tau/db-schema/replication";
import { requireMainReplicationPolicies } from "@tau/db-schema/main-replication";
import SCHEMA_REVISION from "@tau/db-schema/schema/main-version.json";
import wasmUrl from "@sqlite.org/sqlite-wasm/sqlite3.wasm?url";
import { createMobileCapturePlanner, type ReplicaInvoke } from "../replica-capture";
import { mobileReplicaCodecs } from "../replica-codecs";
import { mobileContentReplicaProjection } from "../replica-content-projection";
import type { WorkerReplicaCalls } from "./protocol";

/** 旧队列仍按旧布局确认；新布局只在原生与复制元数据一起提交。 */
export async function upgradeMobileReplica(
  input: WorkerReplicaCalls["upgrade"]["input"],
  transport: ReplicaInvoke
) {
  const { scope, anchor } = input;
  const runtime = await WasmReplicaRuntime.create({ wasmUrl });
  const initial = await transport<{ image: string }>("replica_capture_snapshot", {
    payload: scope,
  });
  const original = runtime.open(standaloneImage(Buffer.from(initial.image, "base64")));
  let previous, history;
  try {
    const hash = original.db
      .prepare("SELECT profile_hash FROM replica_state WHERE id='main'")
      .pluck()
      .get();
    if (typeof hash !== "string")
      throw new Error("REPLICA_PROFILE_MATERIAL_MISSING: 原复制规则身份缺失");
    previous = await recoverMainReplicaProfile(original.db, hash);
    history = await recoverMainReplicaProfilePath(original.db, anchor, previous, SCHEMA_REVISION);
    if (
      scope.configuration.sourceId !== anchor.sourceId ||
      scope.configuration.generation !== anchor.generation ||
      scope.configuration.epoch !== anchor.epoch ||
      scope.configuration.actor !== anchor.actor ||
      scope.configuration.profileHash !== previous.hash
    )
      throw new Error("REPLICA_IDENTITY_CHANGED: 旧队列与原登记不符，原材料保留");
  } finally {
    original.close();
  }
  if (!previous.definition) throw new Error("REPLICA_PROFILE_MATERIAL_MISSING: 原复制定义缺失");
  const capture = await createMobileCapturePlanner(
    scope,
    {
      policies: previous.definition.policies,
      codecs: mobileReplicaCodecs,
      storeOptions: { initialization: "resume", previousProfiles: history.previousProfiles },
    },
    () => undefined,
    transport
  );
  try {
    for (;;) {
      const result = await capture.planner.convert();
      if (result.status === "idle" || (result.status === "committed" && !result.pending)) break;
    }
  } finally {
    await capture.planner.close();
  }
  const prepared = await transport<{ expected: string; image: string }>("replica_upgrade", {
    payload: { command: "preview", scope },
  });
  const driver = runtime.open(standaloneImage(Buffer.from(prepared.image, "base64")));
  let store: ReplicaStore | undefined;
  try {
    const catalog = readReplicationCatalog(driver.db);
    const policies = input.policies ?? requireMainReplicationPolicies(catalog);
    let witness = "";
    const profile = await compileReplicationProfile(
      catalog,
      { ...policies, ...replicaMetadataPolicies },
      async bytes => {
        witness = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        return bytesHash(bytes);
      }
    );
    const previousProfiles =
      profile.hash === previous.hash
        ? history.previousProfiles
        : [...history.previousProfiles, previous];
    driver.startDelta([...REPLICA_METADATA, "schema_meta"]);
    rememberMainReplicaProfileStep(driver.db, anchor, profile, SCHEMA_REVISION);
    store = await ReplicaStore.open(
      driver,
      { source: anchor.sourceId, epoch: anchor.epoch, actor: anchor.actor },
      policies,
      undefined,
      undefined,
      mobileReplicaCodecs,
      {
        initialization: "resume",
        previousProfiles,
        ...mainReplicaStoreOptions(policies, { content: mobileContentReplicaProjection }),
      }
    );
    const bytes = driver.takeDelta();
    const next = {
      ...scope.configuration,
      profileHash: profile.hash,
      tables: [
        ...new Set([...scope.configuration.tables, ...mainReplicaCaptureTables(policies)]),
      ].sort(),
    };
    const reply = await transport<{ token: string }>("replica_upgrade", {
      payload: {
        command: "commit",
        request: {
          scope,
          next,
          expected: prepared.expected,
          bytes: Buffer.from(bytes).toString("base64"),
          profile,
          witness,
        },
      },
    });
    if (!reply || typeof reply.token !== "string" || !reply.token)
      throw new Error("REPLICA_REPLY_INVALID: 升级回执无效，原材料保留");
  } finally {
    if (driver.db.open) driver.stopDelta();
    if (store) store.close();
    else if (driver.db.open) driver.close();
  }
}

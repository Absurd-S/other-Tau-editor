import {
  createMobileChangesetSpools,
  transferMobileReplicaChanges,
} from "../replica-changeset-transfer";
import type { ReplicaChangesetSpool } from "@tau/database-replication/changeset";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import {
  openMobileReplicaFileSnapshot,
  observeMobileReplicaFileSnapshot,
  replicaPlanningDirectory,
} from "../replica-file-snapshot";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { ReplicaStore } from "@tau/database-replication/store";
import {
  upgradeReplicaReferenceStorage,
  completeReplicaMetadataStorage,
  canDeferReplicaMetadataCompaction,
  replicaMetadataPayloadCounts,
} from "@tau/database-replication/metadata-maintenance";
import { retainNativeUpgradeUnknownRows } from "@tau/database-replication/row-witness";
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
import REPLICA_VERSION from "@tau/db-schema/schema/replication-version.json";
import wasmUrl from "@sqlite.org/sqlite-wasm/sqlite3.wasm?url";
import { createMobileCapturePlanner, type ReplicaInvoke } from "../replica-capture";
import { mobileReplicaCodecs } from "../replica-codecs";
import { mobileContentReplicaProjection } from "../replica-content-projection";
import type { WorkerReplicaCalls } from "./protocol";
import { ReplicaDiagnostics } from "@tau/database-replication/diagnostics";

/** 旧队列仍按旧布局确认；新布局只在原生与复制元数据一起提交。 */
export async function upgradeMobileReplica(
  input: WorkerReplicaCalls["upgrade"]["input"],
  transport: ReplicaInvoke
) {
  const { scope, anchor } = input;
  const diagnostics = new ReplicaDiagnostics({
    source: anchor.sourceId,
    epoch: anchor.epoch,
    actor: anchor.actor,
  });
  const step = async <T>(reason: string, work: () => T | Promise<T>): Promise<T> => {
    const started = performance.now();
    diagnostics.emit("lifecycle", "upgrade", { reason, state: "requested", role: "candidate" });
    try {
      const result = await work();
      diagnostics.emit("lifecycle", "upgrade", {
        reason,
        state: "complete",
        durationMs: performance.now() - started,
        role: "candidate",
      });
      return result;
    } catch (error) {
      diagnostics.emit(
        "lifecycle",
        "upgrade",
        { reason, outcome: "error", durationMs: performance.now() - started, role: "candidate" },
        error
      );
      throw error;
    }
  };
  const runtime = await WasmReplicaRuntime.create({
    wasmUrl,
    planningDirectory: replicaPlanningDirectory(scope),
  });
  const spools = await createMobileChangesetSpools(scope);
  let spool: ReplicaChangesetSpool | undefined;
  try {
    const initial = await step("read-original-profile", () =>
      openMobileReplicaFileSnapshot(scope, "capture", runtime, () => undefined, transport)
    );
    const original = initial.driver;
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
        storeOptions: {
          initialization: "resume",
          previousProfiles: history.previousProfiles,
          protocolEpoch: REPLICA_VERSION.protocolEpoch,
        },
      },
      () => undefined,
      transport,
      runtime
    );
    try {
      await step("confirm-original-capture", async () => {
        for (;;) {
          const result = await capture.planner.convert();
          if (result.status === "idle" || (result.status === "committed" && !result.pending)) break;
        }
      });
    } finally {
      await capture.planner.close();
    }
    const prepared = await step("prepare-upgrade-file", () =>
      observeMobileReplicaFileSnapshot(scope, "upgrade", runtime, () => undefined, transport)
    );
    if (prepared.status !== "snapshot")
      throw new Error("REPLICA_REPLY_INVALID: 升级文件预检未打开");
    const driver = prepared.driver;
    let store: ReplicaStore | undefined;
    const summarizeRows = () => {
      const { payloads: count, witnesses: applied } = replicaMetadataPayloadCounts(driver.db);
      diagnostics.emit("lifecycle", "upgrade", {
        reason: "row-storage-summary",
        count,
        applied,
        pending: count - applied,
        role: "candidate",
      });
    };
    try {
      await step("reference-layout", () =>
        driver.db.transaction(() => upgradeReplicaReferenceStorage(driver.db)).immediate()
      );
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
      driver.startDelta([
        ...profile.tables.map(table => table.name),
        ...REPLICA_METADATA,
        "schema_meta",
      ]);
      rememberMainReplicaProfileStep(driver.db, anchor, profile, SCHEMA_REVISION);
      const expandUnknownForInstall = retainNativeUpgradeUnknownRows(driver.db);
      const deferCompaction = canDeferReplicaMetadataCompaction(driver.db);
      store = await step("logical-storage-and-profile", () =>
        ReplicaStore.open(
          driver,
          { source: anchor.sourceId, epoch: anchor.epoch, actor: anchor.actor },
          policies,
          undefined,
          undefined,
          mobileReplicaCodecs,
          {
            initialization: "resume",
            previousProfiles,
            protocolEpoch: REPLICA_VERSION.protocolEpoch,
            ...mainReplicaStoreOptions(policies, { content: mobileContentReplicaProjection }),
            compactMetadata: deferCompaction ? false : undefined,
          }
        )
      );
      summarizeRows();
      await step("complete-storage", () =>
        driver.db.transaction(() => completeReplicaMetadataStorage(driver.db)).immediate()
      );
      summarizeRows();
      expandUnknownForInstall();
      const output = await spools.create();
      spool = output;
      await step("export-upgrade-changes", () => driver.writeDelta(bytes => output.write(bytes)));
      const changes = output.seal();
      const next = {
        ...scope.configuration,
        profileHash: profile.hash,
        tables: [
          ...new Set([...scope.configuration.tables, ...mainReplicaCaptureTables(policies)]),
        ].sort(),
      };
      const token = await step("commit-upgrade-changes", () =>
        transferMobileReplicaChanges(
          scope,
          {
            expected: prepared.stamp,
            changes,
            target: {
              kind: "upgrade",
              plan: {
                next,
                profile,
                witness,
                protocolEpoch: REPLICA_VERSION.protocolEpoch,
                referenceStorage: 2,
              },
            },
          },
          transport
        )
      );
      if (typeof token !== "string" || !token)
        throw new Error("REPLICA_REPLY_INVALID: 升级回执无效，原材料保留");
    } finally {
      if (driver.db.open) driver.stopDelta();
      if (store) store.close();
      else if (driver.db.open) driver.close();
    }
  } finally {
    spool?.close();
    await spools.close();
    await runtime.closePlanningFiles();
  }
}

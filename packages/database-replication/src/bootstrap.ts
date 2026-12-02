import { canonicalJson, REPLICA_METADATA } from "@tau/db-schema/replication";
import type { CapturedSourceOptions } from "./captured-source";
import type { ReplicaDriver } from "./driver";
import { ReplicaStore } from "./store";
import { standaloneImage } from "./physical";

export type ReplicaBootstrapObservation =
  | { readonly status: "ready" }
  | { readonly status: "snapshot"; readonly stamp: string; readonly image: Uint8Array };
export interface ReplicaBootstrapAccess {
  observe(): Promise<ReplicaBootstrapObservation>;
  createDriver(image: Uint8Array): Promise<ReplicaDriver>;
  commit(input: { expected: string; bytes: Uint8Array }): Promise<string | null>;
  check(): void;
}

const metadata = ["replica_state", "replica_identity", "replica_rows", "replica_capture_state"];

/** 首次基线只规划元数据；捕获配置由原生与准确候选在同一短事务启用。 */
export async function prepareReplicaBootstrap(
  options: Omit<CapturedSourceOptions, "createDriver">,
  access: ReplicaBootstrapAccess
): Promise<void> {
  const configuration = structuredClone(options.configuration);
  const policies = structuredClone(options.policies);
  for (let attempt = 0; attempt < 3; attempt++) {
    access.check();
    const observation = await access.observe();
    access.check();
    if (observation?.status === "ready") return;
    if (
      observation?.status !== "snapshot" ||
      typeof observation.stamp !== "string" ||
      !observation.stamp ||
      observation.stamp.length > 1024 ||
      !(observation.image instanceof Uint8Array) ||
      !observation.image.length ||
      observation.image.length > 256 * 1024 * 1024
    )
      throw new Error("REPLICA_REPLY_INVALID: 首次登记观察无效，原材料保留");
    let driver: ReplicaDriver | undefined;
    let store: ReplicaStore | undefined;
    let bytes: Uint8Array;
    try {
      driver = await access.createDriver(standaloneImage(observation.image));
      access.check();
      driver.startDelta([...new Set([...configuration.tables, ...REPLICA_METADATA])]);
      store = await ReplicaStore.open(
        driver,
        {
          source: configuration.sourceId,
          epoch: configuration.epoch,
          actor: configuration.actor,
        },
        policies,
        undefined,
        undefined,
        options.codecs,
        options.storeOptions
      );
      access.check();
      if (store.profile.hash !== configuration.profileHash)
        throw new Error("REPLICA_PROFILE_CHANGED: 首次登记结构不匹配，原材料保留");
      if (store.profile.tables.some(table => !configuration.tables.includes(table.name)))
        throw new Error("REPLICA_CAPTURE_MIGRATION_REQUIRED: 首次捕获范围未覆盖全部基线事实");
      driver.db
        .prepare(
          "INSERT INTO replica_capture_state(id,configuration,schema_cookie) VALUES('main',?,?)"
        )
        .run(canonicalJson(configuration), driver.db.pragma("schema_version", { simple: true }));
      bytes = driver.takeDelta();
      if (
        !bytes.length ||
        bytes.length > 64 * 1024 * 1024 ||
        driver.inspect(bytes).some(row => !metadata.some(name => name === row.table))
      )
        throw new Error("REPLICA_BOOTSTRAP_INVALID: 首次基线不能修改用户事实或超出预算");
    } finally {
      if (driver?.db.open) {
        driver.stopDelta();
        if (store) store.close();
        else driver.close();
      }
    }
    access.check();
    const committed = await access.commit({ expected: observation.stamp, bytes });
    access.check();
    if (committed !== null) {
      if (typeof committed !== "string" || !committed)
        throw new Error("REPLICA_REPLY_INVALID: 首次登记提交回执无效");
      return;
    }
  }
  throw new Error("REPLICA_BOOTSTRAP_CONFLICT: 首次登记期间资料持续变化，原资料保留，可重试");
}

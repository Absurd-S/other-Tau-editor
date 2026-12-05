import {
  canonicalJson,
  compileReplicationProfile,
  replicaMetadataPolicies,
  REPLICA_METADATA,
} from "@tau/db-schema/replication";
import {
  isBootstrapProfileMaterial,
  prepareReplicaBootstrap,
  type ReplicaBootstrapAccess,
} from "./bootstrap";
import type { CapturedSourceOptions } from "./captured-source";
import { readReplicationCatalog, quoteIdentifier } from "./catalog";
import { applyAllocatorSequences } from "./allocator-sequences";
import { createHash } from "./crypto";
import type { ReplicaDriver } from "./driver";

const baseline = ["replica_state", "replica_identity", "replica_rows", "replica_capture_state"];

/** 直连宿主的加入也在隔离副本规划；原连接只在最后的CAS事务接纳完整基线。 */
export async function prepareDriverReplicaJoin(
  driver: ReplicaDriver,
  options: Omit<CapturedSourceOptions, "createDriver">,
  access: Pick<ReplicaBootstrapAccess, "check" | "createDriver"> &
    Required<Pick<ReplicaBootstrapAccess, "checkpoint">> & {
      beforeCommit(): Promise<void>;
    }
): Promise<void> {
  const configuration = structuredClone(options.configuration);
  const policies = structuredClone(options.policies);
  access.check();
  const profile = await compileReplicationProfile(
    readReplicationCatalog(driver.db),
    { ...policies, ...replicaMetadataPolicies },
    async bytes => createHash("sha256").update(bytes).digest("hex")
  );
  access.check();
  if (profile.hash !== configuration.profileHash)
    throw new Error("REPLICA_PROFILE_CHANGED: 原连接与基线登记结构不符");
  const facts = profile.tables.map(table => table.name).sort();
  const observed = [
    ...new Set([
      ...configuration.tables,
      ...REPLICA_METADATA,
      ...baseline,
      ...(driver.db
        .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='schema_meta'")
        .get()
        ? ["schema_meta"]
        : []),
    ]),
  ];
  const ready = () => {
    access.check();
    const state = driver.db
      .prepare("SELECT source_id,epoch,actor_id,profile_hash FROM replica_state WHERE id='main'")
      .get() as
      | { source_id: string; epoch: string; actor_id: string; profile_hash: string }
      | undefined;
    if (state) {
      const capture = driver.db
        .prepare("SELECT configuration,schema_cookie FROM replica_capture_state WHERE id='main'")
        .get() as { configuration: string; schema_cookie: bigint } | undefined;
      if (
        state.source_id !== configuration.sourceId ||
        state.epoch !== configuration.epoch ||
        state.actor_id !== configuration.actor ||
        state.profile_hash !== configuration.profileHash ||
        !capture ||
        canonicalJson(JSON.parse(capture.configuration)) !== canonicalJson(configuration) ||
        capture.schema_cookie !==
          BigInt(driver.db.pragma("schema_version", { simple: true }) as bigint)
      )
        throw new Error("REPLICA_REGISTRATION_MIGRATION_REQUIRED: 原基线或捕获与登记不符");
      return true;
    }
    for (const table of REPLICA_METADATA) {
      const where = table === "replica_install_context" ? " WHERE id<>'main' OR active<>0" : "";
      if (driver.db.prepare(`SELECT 1 FROM ${quoteIdentifier(table)}${where} LIMIT 1`).get())
        throw new Error("REPLICA_REGISTRATION_MIGRATION_REQUIRED: 旧复制或捕获材料须显式接管");
    }
    return false;
  };
  await prepareReplicaBootstrap(
    { ...options, configuration, policies },
    {
      ...access,
      async observe() {
        return driver.db
          .transaction(() => {
            if (ready()) return { status: "ready" as const };
            const size = driver.db
              .prepare("SELECT page_count*page_size FROM pragma_page_count(),pragma_page_size()")
              .pluck()
              .get() as bigint;
            if (size <= 0n || size > 256n * 1024n * 1024n)
              throw new Error("REPLICA_BOOTSTRAP_CAPACITY: 首次登记映像超过预算");
            const stamp = driver.stamp(),
              image = driver.db.serialize();
            if (driver.stamp() !== stamp)
              throw new Error("REPLICA_BOOTSTRAP_CONFLICT: 原连接观察已变化");
            return { status: "snapshot" as const, stamp, image };
          })
          .deferred();
      },
      async commit(input) {
        await access.beforeCommit();
        access.check();
        const committed = driver.db
          .transaction(() => {
            if (ready()) return true;
            if (driver.stamp() !== input.expected) return false;
            const join = input.join;
            if (
              !join ||
              !input.bytes.length ||
              input.bytes.length > 64 * 1024 * 1024 ||
              createHash("sha256").update(join.profile).digest("hex") !== profile.hash ||
              canonicalJson(join.tables) !== canonicalJson(facts)
            )
              throw new Error("REPLICA_BOOTSTRAP_INVALID: 加入范围或结构见证与原登记不符");
            for (const table of facts)
              if (driver.db.prepare(`SELECT 1 FROM ${quoteIdentifier(table)} LIMIT 1`).get())
                throw new Error("REPLICA_BOOTSTRAP_NOT_EMPTY: 加入不能覆盖现有资料");
            const rows = driver.inspect(input.bytes);
            if (
              !rows.length ||
              rows.some(
                row =>
                  row.operation !== "insert" ||
                  (row.table === "schema_meta"
                    ? !isBootstrapProfileMaterial(row, configuration.profileHash)
                    : !baseline.includes(row.table) && !facts.includes(row.table))
              )
            )
              throw new Error("REPLICA_BOOTSTRAP_INVALID: 首次基线越出核验范围");
            driver.runVerified(rows, observed, () => driver.apply(input.bytes));
            applyAllocatorSequences(driver, join.sequences, configuration.tables);
            if (!ready()) throw new Error("REPLICA_BOOTSTRAP_INVALID: 基线未完整安装");
            if ((driver.db.pragma("foreign_key_check") as unknown[]).length)
              throw new Error("REPLICA_BOOTSTRAP_INVALID: 基线未通过外键核验");
            access.check();
            return true;
          })
          .immediate();
        return committed ? driver.stamp() : null;
      },
    }
  );
}

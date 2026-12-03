import { invoke } from "@tauri-apps/api/core";
import {
  resolveReplicationCatalog,
  type ReplicationCatalogTable,
} from "@tau/database-replication/catalog";
import {
  assertObservedMainReplicaRegistration,
  inspectMainReplicaRegistrationObservation,
  requestMainReplicaRegistrationObservation,
  mainReplicaLibraryRequest,
  type MainReplicaEnrollment,
  type MainReplicaRegistrationObservation,
  type ReplicaLibraryRequest,
} from "@tau/database-replication/main/registration";
import { mainReplicaCaptureTables } from "@tau/database-replication/main/storage";
import {
  requireCurrentReplicaRegistration,
  type ReplicaRegistration,
  type ReplicaRegistrationLibrary,
  type ReplicaRegistrations,
  replicaPairing,
} from "@tau/database-replication/registration";
import type { TableDefinition, TablePolicy } from "@tau/db-schema/replication";
import type { CapturedSourceConfiguration } from "@tau/database-replication/captured-source";
import { trackLibraryRequest } from "./ipc-requests";
import { assertContentWriteContext, type ContentWriteContext } from "./content-write-context";
import type { ReplicaInvoke } from "./replica-capture";
import { MobileReplicaHost, type MobileReplicaRegistration } from "./replica-host";
import { mobileReplicaRegistrations } from "./replica-registration-storage";
import { notifyReplicaIntent } from "./database-runtime";
import { bootstrapMobileReplicaWorker } from "./replica-worker/endpoint";
import type { ReplicaObjectProvider } from "@tau/database-replication/transport";

type NativeRegistrationObservation = Omit<MainReplicaRegistrationObservation, "catalog"> & {
  readonly catalog: readonly ReplicationCatalogTable[];
  readonly capture?: CapturedSourceConfiguration;
};
interface ObservationInput {
  readonly context: ContentWriteContext;
  readonly check: () => void;
  readonly transport?: ReplicaInvoke;
}

function captureConfiguration(
  registration: ReplicaRegistration,
  policies: Readonly<Record<string, TablePolicy>>,
  retained?: CapturedSourceConfiguration
): CapturedSourceConfiguration {
  return {
    sourceId: registration.sourceId,
    generation: registration.generation,
    epoch: registration.epoch,
    actor: registration.actor,
    profileHash: registration.profileHash,
    tables: [
      ...new Set([...mainReplicaCaptureTables(policies), ...(retained?.tables ?? [])]),
    ].sort(),
  };
}
export async function observeMobileReplicaRegistration(input: ObservationInput) {
  input.check();
  assertContentWriteContext(input.context);
  const observation = await trackLibraryRequest(
    (input.transport ?? invoke)<NativeRegistrationObservation>("replica_registration_observe", {
      payload: { database: input.context.database, generation: input.context.generation },
    }),
    "replica_registration_observe"
  );
  input.check();
  assertContentWriteContext(input.context);
  if (observation.generation !== input.context.generation)
    throw new Error("DATABASE_REPLACED: 同步登记观察已失效");
  return { ...observation, catalog: resolveReplicationCatalog(observation.catalog) };
}
export async function admitMobileReplicaRegistration(
  input: ObservationInput,
  library: ReplicaRegistrationLibrary,
  initialization: "create" | "join"
) {
  input.check();
  assertContentWriteContext(input.context);
  const observed = await trackLibraryRequest(
    (input.transport ?? invoke)<NativeRegistrationObservation>("replica_registration_admit", {
      payload: {
        database: input.context.database,
        generation: library.generation,
        sourceId: library.sourceId,
        profileHash: library.profileHash,
        schemaRevision: library.schemaRevision,
        initialization,
      },
    }),
    "replica_registration_admit"
  );
  input.check();
  assertContentWriteContext(input.context);
  return { ...observed, catalog: resolveReplicationCatalog(observed.catalog) };
}
export async function describeMobileReplicaLibrary(input: ObservationInput) {
  const inspected = await inspectMainReplicaRegistrationObservation(
    await observeMobileReplicaRegistration(input),
    mobileReplicaRegistrations
  );
  input.check();
  assertContentWriteContext(input.context);
  if (!inspected?.initialized || inspected.registration.phase !== "active")
    throw new Error("REPLICA_PAIRING_NOT_READY: 当前资料库的自动同步尚未就绪");
  return replicaPairing(inspected.registration);
}
export async function requestMobileReplicaRegistration(
  input: ObservationInput & {
    readonly enrollment: MainReplicaEnrollment;
    readonly registrations?: ReplicaRegistrations;
    readonly policies?: (
      catalog: readonly TableDefinition[]
    ) => Readonly<Record<string, TablePolicy>>;
  }
): Promise<ReplicaRegistration> {
  const check = () => {
    input.check();
    assertContentWriteContext(input.context);
  };
  const registration = await requestMainReplicaRegistrationObservation(
    await observeMobileReplicaRegistration(input),
    input.registrations ?? mobileReplicaRegistrations,
    input.enrollment,
    input.policies,
    check,
    library => admitMobileReplicaRegistration(input, library, input.enrollment.initialization)
  );
  check();
  notifyReplicaIntent(input.context.database);
  return registration;
}

async function observeReplicaCandidate(
  candidate: ReplicaLibraryRequest,
  input: Pick<ObservationInput, "check" | "transport">,
  command: "replica_library_prepare" | "replica_library_observe"
) {
  input.check();
  const value = await trackLibraryRequest(
    (input.transport ?? invoke)<NativeRegistrationObservation>(command, { payload: candidate }),
    command
  );
  input.check();
  if (value.generation !== candidate.id) throw new Error("DATABASE_REPLACED: 配对候选代次已变化");
  return { ...value, catalog: resolveReplicationCatalog(value.catalog) };
}

export async function prepareMobileReplicaLibrary(input: {
  readonly id: string;
  readonly name: string;
  readonly enrollment: Extract<MainReplicaEnrollment, { initialization: "join" }>;
  readonly check: () => void;
  readonly transport?: ReplicaInvoke;
  readonly registrations?: ReplicaRegistrations;
  readonly policies?: (
    catalog: readonly TableDefinition[]
  ) => Readonly<Record<string, TablePolicy>>;
}) {
  const candidate = mainReplicaLibraryRequest(input.id, input.name, input.enrollment);
  const observe = () => observeReplicaCandidate(candidate, input, "replica_library_prepare");
  const registration = await requestMainReplicaRegistrationObservation(
    await observe(),
    input.registrations ?? mobileReplicaRegistrations,
    input.enrollment,
    input.policies,
    input.check
  );
  assertObservedMainReplicaRegistration(await observe(), registration);
  return { candidate, registration };
}

export async function installMobileReplicaLibrary(
  input: Parameters<typeof prepareMobileReplicaLibrary>[0] & {
    readonly checkpointProvider: Pick<ReplicaObjectProvider, "get">;
    readonly signal?: AbortSignal;
  }
) {
  const check = () => {
    input.check();
    input.signal?.throwIfAborted();
  };
  check();
  const prepared = await prepareMobileReplicaLibrary({ ...input, check });
  const registrations = input.registrations ?? mobileReplicaRegistrations;
  let registration = prepared.registration;
  const current = async () => {
    check();
    registration = await requireCurrentReplicaRegistration(registrations, registration);
    check();
    if (!registration.enabled)
      throw new Error("REPLICA_REGISTRATION_PAUSED: 首次加入已暂停，原候选保留");
    return registration;
  };
  const observe = () =>
    observeReplicaCandidate(prepared.candidate, { ...input, check }, "replica_library_observe");
  const observed = await observe();
  const inspected = await inspectMainReplicaRegistrationObservation(
    observed,
    registrations,
    input.policies
  );
  if (!inspected) throw new Error("REPLICA_REGISTRATION_MIGRATION_REQUIRED: 候选缺少原登记");
  await current();
  const configuration = captureConfiguration(registration, inspected.policies, observed.capture);
  const scope = { candidate: prepared.candidate, configuration };
  const invokeCandidate = input.transport ?? invoke;
  const lease = await trackLibraryRequest(
    invokeCandidate<string>("replica_library_bootstrap_open", { payload: scope }),
    "replica_library_bootstrap_open"
  );
  if (typeof lease !== "string" || !lease || lease.length > 256)
    throw new Error("REPLICA_REPLY_INVALID: 候选租约回执无效");
  let result: { ok: true; value: typeof prepared } | { ok: false; error: unknown };
  try {
    check();
    const transport: ReplicaInvoke = async <T>(
      command: string,
      args: { payload: unknown }
    ): Promise<T> => {
      await current();
      let target: string, payload: unknown;
      if (command === "replica_bootstrap_observe") {
        target = "replica_library_bootstrap_observe";
        payload = { lease };
      } else if (command === "replica_bootstrap_commit") {
        const proposal = args.payload as { expected: unknown; bytes: unknown; join: unknown };
        target = "replica_library_bootstrap_commit";
        payload = {
          lease,
          expected: proposal.expected,
          bytes: proposal.bytes,
          join: proposal.join,
        };
      } else throw new Error("REPLICA_REQUEST_INVALID: 独立候选只允许基线观察与提交");
      const value = await invokeCandidate<T>(target, { payload });
      await current();
      return value;
    };
    await bootstrapMobileReplicaWorker(
      { database: prepared.candidate.name, configuration },
      {
        policies: inspected.policies,
        bootstrap: "join",
        schemaRevision: registration.schemaRevision,
      },
      check,
      transport,
      {
        async get(name) {
          await current();
          const value = await input.checkpointProvider.get(name);
          await current();
          return value;
        },
      },
      input.signal
    );
    await current();
    if (!assertObservedMainReplicaRegistration(await observe(), registration))
      throw new Error("REPLICA_REGISTRATION_MIGRATION_REQUIRED: 候选基线未就绪，禁止发布");
    registration = await registrations.update(await current(), { phase: "active" });
    check();
    result = { ok: true, value: { ...prepared, registration } };
  } catch (error) {
    result = { ok: false, error };
  }
  try {
    await trackLibraryRequest(
      invokeCandidate<void>("replica_library_bootstrap_close", { payload: { lease } }),
      "replica_library_bootstrap_close"
    );
  } catch (cleanup) {
    result = {
      ok: false,
      error: result.ok
        ? cleanup
        : new AggregateError(
            [result.error, cleanup],
            `候选安装与租约释放失败：${result.error instanceof Error ? result.error.message : String(result.error)}`
          ),
    };
  }
  if (!result.ok) throw result.error;
  return result.value;
}

export async function publishMobileReplicaLibrary(
  input: Parameters<typeof prepareMobileReplicaLibrary>[0] & { readonly signal?: AbortSignal }
) {
  const check = () => {
    input.check();
    input.signal?.throwIfAborted();
  };
  const candidate = mainReplicaLibraryRequest(input.id, input.name, input.enrollment);
  const registrations = input.registrations ?? mobileReplicaRegistrations;
  const observe = async () => {
    check();
    const value = await trackLibraryRequest(
      (input.transport ?? invoke)<NativeRegistrationObservation & { published: boolean }>(
        "replica_library_publication_observe",
        { payload: candidate }
      ),
      "replica_library_publication_observe"
    );
    check();
    if (value.generation !== candidate.id || typeof value.published !== "boolean")
      throw new Error("REPLICA_REPLY_INVALID: 发布观察回执无效");
    return { ...value, catalog: resolveReplicationCatalog(value.catalog) };
  };
  // 发布重试只观察原目标，不能重新准备或安装已迁出的候选。
  const observed = await observe();
  const inspected = await inspectMainReplicaRegistrationObservation(
    observed,
    registrations,
    input.policies
  );
  if (!inspected || !inspected.initialized)
    throw new Error("REPLICA_REGISTRATION_MIGRATION_REQUIRED: 候选基线未就绪，禁止发布");
  let registration = inspected.registration;
  const current = async () => {
    check();
    registration = await requireCurrentReplicaRegistration(registrations, registration);
    check();
    if (!registration.enabled || registration.phase !== "active")
      throw new Error("REPLICA_REGISTRATION_PAUSED: 发布须有原活动登记，原材料保留");
  };
  await current();
  const configuration = captureConfiguration(registration, inspected.policies, observed.capture);
  const published = await trackLibraryRequest(
    (input.transport ?? invoke)<{ database: string; generation: string }>(
      "replica_library_publish",
      { payload: { candidate, configuration } }
    ),
    "replica_library_publish"
  );
  await current();
  if (published.database !== candidate.name || published.generation !== candidate.id)
    throw new Error("REPLICA_REPLY_INVALID: 正式资料库发布回执无效");
  const confirmed = await observe();
  const verified = await inspectMainReplicaRegistrationObservation(
    confirmed,
    registrations,
    input.policies
  );
  if (!confirmed.published || !verified?.initialized)
    throw new Error("REPLICA_PUBLICATION_PENDING: 正式资料库尚未确认，固定目标保留");
  assertObservedMainReplicaRegistration(confirmed, registration);
  await current();
  return { candidate, registration, database: published.database };
}

export async function restoreMobileReplicaRegistration(input: {
  readonly context: ContentWriteContext;
  readonly registrations: ReplicaRegistrations;
  readonly provider: (
    registration: ReplicaRegistration,
    signal: AbortSignal
  ) => ReturnType<MobileReplicaRegistration["provider"]>;
  readonly check: () => void;
  readonly transport?: ReplicaInvoke;
  readonly policies?: (
    catalog: readonly TableDefinition[]
  ) => Readonly<Record<string, TablePolicy>>;
}): Promise<MobileReplicaHost | undefined> {
  const check = () => {
    input.check();
    assertContentWriteContext(input.context);
  };
  const observe = () => observeMobileReplicaRegistration(input);
  const observation = await observe();
  const inspected = await inspectMainReplicaRegistrationObservation(
    observation,
    input.registrations,
    input.policies
  );
  check();
  if (!inspected) return;
  let registration = inspected.registration;
  const captured = observation.capture;
  if (
    captured &&
    (captured.sourceId !== registration.sourceId ||
      captured.generation !== registration.generation ||
      captured.epoch !== registration.epoch ||
      captured.actor !== registration.actor ||
      captured.profileHash !== registration.profileHash)
  )
    throw new Error("REPLICA_REGISTRATION_MIGRATION_REQUIRED: 原捕获配置身份不匹配，原材料保留");
  const current = async () => {
    check();
    const saved = await requireCurrentReplicaRegistration(input.registrations, registration);
    check();
    registration = saved;
    return saved;
  };
  return new MobileReplicaHost(
    {
      scope: {
        database: input.context.database,
        configuration: captureConfiguration(registration, inspected.policies, captured),
      },
      options: {
        policies: inspected.policies,
        ...(!inspected.initialized
          ? registration.initialization === "join"
            ? { bootstrap: "join" as const, schemaRevision: registration.schemaRevision }
            : { bootstrap: "create" as const }
          : {}),
      },
      schemaRevision: registration.schemaRevision,
      enabled: async () => (await current()).enabled,
      async ready() {
        if (!assertObservedMainReplicaRegistration(await observe(), registration))
          throw new Error("REPLICA_REGISTRATION_MIGRATION_REQUIRED: 登记基线未就绪，禁止发布");
        registration = await input.registrations.update(await current(), { phase: "active" });
        check();
      },
      async provider(signal) {
        const saved = await current();
        signal.throwIfAborted();
        if (!saved.enabled) throw new Error("REPLICA_REGISTRATION_PAUSED: 同步已暂停");
        return input.provider(saved, signal);
      },
    },
    check,
    input.transport
  );
}

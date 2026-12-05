import {
  inspectMainReplicaRegistrationObservation,
  type MainReplicaControlRequest,
  type MainReplicaControlStatus,
} from "@tau/database-replication/main/registration";
import {
  requireCurrentReplicaRegistration,
  type ReplicaRegistrations,
} from "@tau/database-replication/registration";
import { assertContentWriteContext, type ContentWriteContext } from "./content-write-context";
import { notifyReplicaIntent } from "./database-runtime";
import { mobileReplicaBackgroundStatus, stopMobileReplicaBackground } from "./replica-background";
import {
  prepareMobileReplicaRegistration,
  observeMobileReplicaRegistration,
  requestMobileReplicaRegistration,
} from "./replica-registration";
import { mobileReplicaRegistrations } from "./replica-registration-storage";

interface ControlInput {
  readonly context: ContentWriteContext;
  readonly check: () => void;
  readonly registrations?: ReplicaRegistrations;
}
export async function readMobileReplicaControl(
  input: ControlInput
): Promise<MainReplicaControlStatus> {
  input.check();
  assertContentWriteContext(input.context);
  const saved = await (input.registrations ?? mobileReplicaRegistrations).readGeneration(
    input.context.generation
  );
  input.check();
  assertContentWriteContext(input.context);
  const pluginStorage = !saved
    ? (await observeMobileReplicaRegistration(input)).pluginStorage
    : undefined;
  return {
    ...(pluginStorage?.undeclared.length ? { pluginStorage } : {}),
    ...(saved
      ? {
          registration: {
            providerId: saved.providerId,
            enabled: saved.enabled,
            phase: saved.phase,
            intentId: saved.intentId,
          },
        }
      : {}),
    runtime: mobileReplicaBackgroundStatus(input.context),
  };
}

export async function setMobileReplicaControl(
  input: ControlInput &
    Pick<Parameters<typeof requestMobileReplicaRegistration>[0], "transport" | "policies"> & {
      readonly request: MainReplicaControlRequest;
    }
): Promise<MainReplicaControlStatus> {
  const { request } = input;
  const conflict = () =>
    new Error("REPLICA_REGISTRATION_CONFLICT: 启停意图已变化，请读取当前状态后重试");
  if (
    !request ||
    typeof request.enabled !== "boolean" ||
    (request.intentId !== undefined && typeof request.intentId !== "string") ||
    (request.providerId !== undefined && typeof request.providerId !== "string")
  )
    throw conflict();
  const check = () => {
    input.check();
    assertContentWriteContext(input.context);
  };
  const registrations = input.registrations ?? mobileReplicaRegistrations;
  check();
  let saved = await registrations.readGeneration(input.context.generation);
  check();
  if (saved?.intentId !== request.intentId) throw conflict();
  let changed = false;
  try {
    if (request.enabled) {
      if (!request.providerId || (saved && saved.providerId !== request.providerId))
        throw new Error("REPLICA_PROVIDER_CHANGED: 请使用原同步服务继续，原登记与队列保留");
      if (saved) {
        const inspected = await inspectMainReplicaRegistrationObservation(
          await observeMobileReplicaRegistration({ ...input, check }),
          registrations,
          input.policies
        );
        check();
        if (!inspected) throw conflict();
        const admitted = await prepareMobileReplicaRegistration({ ...input, check });
        const confirmed = await inspectMainReplicaRegistrationObservation(
          admitted,
          registrations,
          input.policies
        );
        check();
        if (!confirmed) throw conflict();
        const current = await requireCurrentReplicaRegistration(registrations, saved);
        check();
        if (current.intentId !== saved.intentId) throw conflict();
      } else {
        saved = await requestMobileReplicaRegistration({
          ...input,
          localReadOnlyPlugins: request.localReadOnlyPlugins,
          check,
          registrations,
          enrollment: { initialization: "create", providerId: request.providerId },
        });
      }
      check();
      await registrations.update(saved, { enabled: true });
      changed = true;
      check();
    } else {
      if (!saved) throw conflict();
      await registrations.update(saved, { enabled: false });
      changed = true;
      check();
      await stopMobileReplicaBackground(input.context);
      check();
    }
  } finally {
    // 普通后台是唯一宿主入口；暂停后原生捕获继续保留本机写入。
    if (changed) notifyReplicaIntent(input.context.database);
  }
  return readMobileReplicaControl(input);
}

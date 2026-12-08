import { invoke } from "@tauri-apps/api/core";
import type {
  ReplicaRegistration,
  ReplicaRegistrations,
} from "@tau/database-replication/registration";
import type { ReplicaEndpoint } from "@tau/database-replication/transport";
import type { NativeRegistrationObservation } from "./replica-registration";
import type { MobileCaptureScope, ReplicaInvoke } from "./replica-capture";
import { trackLibraryRequest } from "./ipc-requests";

export async function confirmMobileReplicaActor(input: {
  database: string;
  observation: Pick<NativeRegistrationObservation, "generation" | "state" | "capture">;
  registrations: ReplicaRegistrations;
  transport?: ReplicaInvoke;
  check: () => void;
}): Promise<ReplicaRegistration | undefined> {
  input.check();
  const saved = await input.registrations.readGeneration(input.observation.generation);
  if (!saved) return;
  const intent = await input.registrations.actorReplacement(saved, true);
  input.check();
  if (!intent || input.observation.state?.actor !== intent.actor) return;
  const configuration = input.observation.capture;
  if (!configuration || configuration.actor !== intent.actor)
    throw new Error("REPLICA_ACTOR_REPLACEMENT_INVALID");
  const result = await trackLibraryRequest(
    (input.transport ?? invoke)<string | null>("replica_actor_replace", {
      payload: { scope: { database: input.database, configuration }, intent, expected: "" },
    }),
    "replica_actor_replace"
  );
  input.check();
  if (!result) throw new Error("REPLICA_ACTOR_REPLACEMENT_WAITING");
  const completed = await input.registrations.completeActorReplacement(intent, intent.actor);
  input.check();
  return completed;
}

export async function rejoinMobileReplicaActor(input: {
  registration: ReplicaRegistration;
  registrations: ReplicaRegistrations;
  scope: MobileCaptureScope;
  endpoint: Pick<ReplicaEndpoint, "reconcile" | "flushPublications">;
  close: () => Promise<void>;
  check: () => void;
  transport?: ReplicaInvoke;
}): Promise<ReplicaRegistration> {
  const request = async <T>(command: string, payload: unknown) => {
    input.check();
    const value = await trackLibraryRequest(
      (input.transport ?? invoke)<T>(command, { payload }),
      command
    );
    input.check();
    return value;
  };
  await input.endpoint.reconcile();
  if (!input.endpoint.flushPublications) throw new Error("REPLICA_ACTOR_REPLACEMENT_WAITING");
  let remaining = true;
  while (remaining) {
    input.check();
    const result = await input.endpoint.flushPublications();
    if (result.waiting.length || result.failed.length || (result.pending && !result.sealed.length))
      throw new Error("REPLICA_ACTOR_REPLACEMENT_WAITING: 原发布组尚未封口，原队列保留");
    remaining = result.hasMore;
  }
  const observed = await request<{ actor: string; stamp: string; retirement: string | null }>(
    "replica_actor_observe",
    input.scope
  );
  if (!observed.retirement || observed.actor !== input.registration.actor)
    throw new Error("REPLICA_ACTOR_REPLACEMENT_WAITING: 尚无已确认退役原件");
  const intent = await input.registrations.requestActorReplacement(
    input.registration,
    observed.retirement
  );
  input.check();
  await input.close();
  input.check();
  const result = await request<string | null>("replica_actor_replace", {
    scope: input.scope,
    intent,
    expected: observed.stamp,
  });
  if (!result) throw new Error("REPLICA_ACTOR_REPLACEMENT_WAITING: 本机原增量已变化，保留意图重试");
  return input.registrations.completeActorReplacement(intent, intent.actor);
}

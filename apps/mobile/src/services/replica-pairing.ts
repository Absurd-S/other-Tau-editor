import type { ReplicaProgressListener } from "@tau/database-replication/progress";
import {
  completeReplicaLibraryPairing,
  type ReplicaLibraryPairingRequest,
  type ReplicaLibraryPairings,
} from "@tau/database-replication/main/library-pairing";
import type { RendererSyncRegistry } from "@tau/plugins/provider-host";
import { readReplicaPairing } from "@tau/database-replication/registration";
import { ReplicaProviderSession } from "@tau/database-replication/provider-session";
import { mobileReplicaPairings } from "./replica-registration-storage";
import { installMobileReplicaLibrary, publishMobileReplicaLibrary } from "./replica-registration";
import { openMobileReplicaProvider } from "../app/plugins/replica";
import { assertContentWriteContext, type ContentWriteContext } from "./content-write-context";

export async function pairMobileReplicaLibrary(
  input: (
    | {
        readonly context: ContentWriteContext;
        readonly recovery?: never;
      }
    | {
        readonly context?: never;
        readonly recovery: { sourceId: string; epoch: string; providerId: string };
      }
  ) & {
    readonly onProgress?: ReplicaProgressListener;
    readonly id: string;
    readonly registry: RendererSyncRegistry;
    readonly check: () => void;
    readonly adopt: (name: string) => Promise<void>;
    readonly pairings?: ReplicaLibraryPairings;
  }
) {
  const check = () => {
    input.check();
    if (input.context) assertContentWriteContext(input.context);
  };
  const options = (request: ReplicaLibraryPairingRequest) => {
    if (input.recovery) {
      const remote = readReplicaPairing(request.pairing);
      if (
        request.providerId !== input.recovery.providerId ||
        remote.sourceId !== input.recovery.sourceId ||
        remote.epoch !== input.recovery.epoch
      )
        throw new Error("REPLICA_PAIRING_CONFLICT");
    }
    if (request.parent !== undefined)
      throw new Error("REPLICA_PAIRING_CONFLICT: 配对目标不属于移动端");
    return {
      id: request.id,
      name: request.name,
      enrollment: {
        initialization: "join" as const,
        providerId: request.providerId,
        pairing: request.pairing,
      },
      check,
    };
  };
  return completeReplicaLibraryPairing({
    pairings: input.pairings ?? mobileReplicaPairings,
    id: input.id,
    check,
    async install(request) {
      const target = options(request);
      input.onProgress?.({ stage: "reading-manifest" });
      const pairing = readReplicaPairing(request.pairing);
      const provider = new ReplicaProviderSession(signal =>
        openMobileReplicaProvider(
          input.registry,
          { ...pairing, providerId: request.providerId },
          signal,
          check
        )
      );
      let failure: unknown;
      try {
        await installMobileReplicaLibrary({
          ...target,
          checkpointProvider: provider,
          onProgress: input.onProgress,
        });
      } catch (error) {
        failure = error;
      }
      try {
        await provider.close();
      } catch (error) {
        failure =
          failure === undefined
            ? error
            : new AggregateError([failure, error], "配对与提供方关闭失败，原材料保留");
      }
      if (failure !== undefined) throw failure;
    },
    publish: request => {
      input.onProgress?.({ stage: "registering" });
      return publishMobileReplicaLibrary(options(request));
    },
    adopt: result => input.adopt(result.database),
  });
}

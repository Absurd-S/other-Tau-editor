import { throttleReplicaProgress } from "@tau/database-replication/progress";
import { app, BrowserWindow, type WebContents } from "electron";
import SCHEMA_REVISION from "@tau/db-schema/schema/main-version.json";
import { describeMainReplicaSchemaHistory } from "@tau/database-replication/main/profile-material";
import { canonicalJson } from "@tau/db-schema/replication";
import { readReplicaPairing, replicaPairing } from "@tau/database-replication/registration";
import { inspectMainReplicaRegistration } from "@tau/database-replication/main/registration";
import { ReplicaProviderSession } from "@tau/database-replication/provider-session";
import {
  publishReplicaLibraryPairing,
  type ReplicaLibraryPairingRequest,
} from "@tau/database-replication/main/library-pairing";
import {
  desktopReplicaPairings,
  desktopReplicaRegistrations,
} from "../../modules/database-replication/registration-storage";
import { libraryRegistry } from "./host";
import { normalizeLibraryName, canonicalDirectory } from "./files";
import { libraryNameForRequest } from "./request";
import database from "../../modules/database";
import settings from "../../modules/user-setting";
import { pluginSyncSessions, syncRendererWorkspace } from "../plugin-sync";
import { installDesktopReplicaLibrary } from "./replica-installation";
import { publishDesktopReplicaLibrary } from "./replica-publication";

export async function beginDesktopReplicaPairing(input: ReplicaLibraryPairingRequest) {
  if (typeof input.parent !== "string")
    throw new Error("REPLICA_PAIRING_TARGET_INVALID: 请选择新资料库的位置");
  return desktopReplicaPairings.begin({
    ...input,
    name: normalizeLibraryName(input.name),
    parent: await canonicalDirectory(input.parent),
  });
}

type PairingEvent = { readonly sender: unknown; readonly senderFrame?: unknown };
export async function describeDesktopReplicaLibrary(event: PairingEvent) {
  const name = libraryNameForRequest(event),
    location = libraryRegistry.location(name),
    db = database.getDatabase(name);
  if (!db?.open) throw new Error("DATABASE_REPLACED: 当前资料库尚未连接");
  const inspected = await inspectMainReplicaRegistration(
    db,
    location.id,
    desktopReplicaRegistrations
  );
  if (libraryNameForRequest(event) !== name || database.getDatabase(name) !== db)
    throw new Error("DATABASE_REPLACED: 原资料库已变化");
  if (!inspected?.initialized || inspected.registration.phase !== "active")
    throw new Error("REPLICA_PAIRING_NOT_READY: 当前资料库的自动同步尚未就绪");
  const history = await describeMainReplicaSchemaHistory(
    db,
    inspected.registration,
    inspected.profile,
    SCHEMA_REVISION
  );
  if (libraryNameForRequest(event) !== name || database.getDatabase(name) !== db)
    throw new Error("DATABASE_REPLACED: 原资料库已变化");
  const original = inspected.dataScope;
  return replicaPairing(inspected.registration, {
    profileHash: inspected.profile.hash,
    schemaRevision: SCHEMA_REVISION,
    ...(original &&
    (original.profile !== inspected.profile.hash || original.schemaRevision !== SCHEMA_REVISION)
      ? { dataScope: original }
      : {}),
    ...(history ? { schemaHistory: history.hash } : {}),
  });
}
export async function continueDesktopReplicaPairing(event: PairingEvent, id: string) {
  const name = libraryNameForRequest(event);
  const connection = database.commandConnection(name);
  const sender = event.sender as WebContents;
  const window = BrowserWindow.fromWebContents(sender);
  const workspace = syncRendererWorkspace(sender.id);
  const check = () => {
    if (
      !window ||
      window.isDestroyed() ||
      event.senderFrame !== sender.mainFrame ||
      libraryNameForRequest(event) !== name ||
      database.commandConnection(name).connectionId !== connection.connectionId ||
      syncRendererWorkspace(sender.id) !== workspace
    )
      throw new Error("DATABASE_REPLACED: 配对所属窗口或原资料库已变化");
  };
  const options = (request: ReplicaLibraryPairingRequest) => ({
    profileDirectory: app.getPath("userData"),
    id: request.id,
    name: request.name,
    enrollment: {
      initialization: "join" as const,
      providerId: request.providerId,
      pairing: request.pairing,
    },
    registrations: desktopReplicaRegistrations,
    check,
  });
  const onProgress = throttleReplicaProgress(progress => {
    if (!sender.isDestroyed()) sender.send("database:pair-progress", { id, progress });
  });
  onProgress({ stage: "reading-manifest" });
  const result = await publishReplicaLibraryPairing({
    pairings: desktopReplicaPairings,
    id,
    check,
    async install(request) {
      const pairing = readReplicaPairing(request.pairing);
      const snapshot = await settings.getSettingSnapshot();
      const config = snapshot.sync?.plugin?.configurations?.[request.providerId];
      if (config === undefined)
        throw new Error("REPLICA_PROVIDER_UNAVAILABLE: 原同步服务配置不可用");
      const expected = canonicalJson(config);
      const provider = new ReplicaProviderSession(async signal => {
        check();
        signal.throwIfAborted();
        if (
          canonicalJson(
            (await settings.getSettingSnapshot()).sync.plugin?.configurations?.[request.providerId]
          ) !== expected
        )
          throw new Error("REPLICA_PROVIDER_CHANGED: 原同步服务配置已变化");
        return pluginSyncSessions.openReplica(
          sender.id,
          request.providerId,
          config,
          { source: pairing.sourceId, epoch: pairing.epoch },
          () => {
            try {
              check();
              return !signal.aborted;
            } catch {
              return false;
            }
          }
        );
      });
      let failure: unknown;
      try {
        await installDesktopReplicaLibrary({
          ...options(request),
          checkpointProvider: provider,
          onProgress,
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
    async publish(request) {
      onProgress({ stage: "registering" });
      if (!request.parent) throw new Error("REPLICA_PAIRING_TARGET_INVALID: 原配对目标位置缺失");
      return publishDesktopReplicaLibrary({
        ...options(request),
        parent: request.parent,
        registry: libraryRegistry,
      });
    },
  });
  return {
    operation: result.operation,
    ...(result.published ? { location: result.published.location } : {}),
  };
}

export async function finishDesktopReplicaPairing(event: PairingEvent, id: string) {
  const operation = await desktopReplicaPairings.read();
  if (!operation || operation.request.id !== id)
    throw new Error("REPLICA_PAIRING_CONFLICT: 原配对请求已变化");
  const name = libraryNameForRequest(event);
  if (libraryRegistry.location(name).id !== id || !database.getDatabase(name)?.open)
    throw new Error("REPLICA_PAIRING_PENDING: 原配对目标尚未在此窗口打开");
  return operation.phase === "complete"
    ? operation
    : desktopReplicaPairings.advance(operation, "complete");
}

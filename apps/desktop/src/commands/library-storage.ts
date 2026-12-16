import { libraryStorageCommands } from "./contracts/library-storage";
import type { CreateLibraryRequest, MoveLibraryRequest } from "./contracts/library-storage";
import { withModule } from "./module-init";
import { currentCommandScope } from "@/services/command-context";
import type {
  AttachmentCopyAction,
  LibraryFileContext,
  LibraryFileScope,
  ResourceUpgradeAction,
  ReplicaRecoveryAction,
  LibraryLocation,
} from "./contracts/library-storage";
import type { ReplicaLibraryPairingRequest } from "@tau/database-replication/main/library-pairing";
import type { MainReplicaControlRequest } from "@tau/database-replication/main/registration";
import type { ReplicaSyncConfiguration } from "@tau/database-replication/schedule";

export const recoverReplica = (location: LibraryLocation, action: ReplicaRecoveryAction) =>
  withModule("setting", () =>
    libraryStorageCommands.recoverReplica.call(location.name, location.locationId, action)
  );

export const readReplicaDiagnostics = (scope: LibraryFileScope = { ...currentCommandScope() }) =>
  withModule("setting", () => libraryStorageCommands.replicaDiagnostics.call(scope));
export const readReplicaSchedule = (scope: LibraryFileScope = { ...currentCommandScope() }) =>
  withModule("setting", () => libraryStorageCommands.replicaSchedule.call(scope));
export const writeReplicaSchedule = (
  value: ReplicaSyncConfiguration,
  scope: LibraryFileScope = { ...currentCommandScope() }
) => withModule("setting", () => libraryStorageCommands.replicaConfigure.call(value, scope));
export const syncReplicaNow = (
  scope: LibraryFileScope = { ...currentCommandScope() },
  approved?: readonly string[]
) => withModule("setting", () => libraryStorageCommands.replicaSyncNow.call(scope, approved));
export const readReplicaControl = (scope: LibraryFileScope = { ...currentCommandScope() }) =>
  withModule("setting", () => libraryStorageCommands.replicaStatus.call(scope));
export const setReplicaControl = (
  request: MainReplicaControlRequest,
  scope: LibraryFileScope = { ...currentCommandScope() }
) => withModule("setting", () => libraryStorageCommands.replicaControl.call(request, scope));

export const readReplicaLibraryPairing = () =>
  withModule("setting", () => libraryStorageCommands.pairing.call());
export const describeReplicaLibrary = () =>
  withModule("setting", () => libraryStorageCommands.pairingInfo.call());
export const retainReplicaLibraryPairing = (id: string, retained: boolean) =>
  withModule("setting", () => libraryStorageCommands.retainPairing.call(id, retained));
export const beginReplicaLibraryPairing = (input: ReplicaLibraryPairingRequest) =>
  withModule("setting", () => libraryStorageCommands.beginPairing.call(input));
export const continueReplicaLibraryPairing = (id: string) =>
  withModule("setting", () => libraryStorageCommands.continuePairing.call(id));
export const finishReplicaLibraryPairing = (id: string) =>
  withModule("setting", () => libraryStorageCommands.finishPairing.call(id));

export const readLibraryCatalog = () =>
  withModule("setting", () => libraryStorageCommands.read.call());
export const createLibrary = (request: CreateLibraryRequest) =>
  withModule("setting", () => libraryStorageCommands.create.call(request));
export const openLibraryDirectory = (directory: string) =>
  withModule("setting", () => libraryStorageCommands.open.call(directory));
export const relocateLibraryDirectory = (name: string, locationId: string, directory: string) =>
  withModule("setting", () => libraryStorageCommands.relocate.call(name, locationId, directory));
export const detachLibrary = (name: string, locationId: string) =>
  withModule("setting", () => libraryStorageCommands.detach.call(name, locationId));
export const readLibraryMoves = () =>
  withModule("setting", () => libraryStorageCommands.moves.call());
export const moveLibraryDirectory = (request: MoveLibraryRequest) =>
  withModule("setting", () => libraryStorageCommands.move.call(request));
export const readLibraryFileContext = (
  scope: LibraryFileScope | undefined = currentCommandScope()
) => withModule("setting", () => libraryStorageCommands.context.call(scope));
export const upgradeLibraryResources = (
  scope: LibraryFileScope,
  action: ResourceUpgradeAction,
  run = ""
) => withModule("setting", () => libraryStorageCommands.resourceUpgrade.call(scope, action, run));
export const startLibraryResource = (context: LibraryFileContext) =>
  withModule("setting", () => libraryStorageCommands.startResource.call(context));
export const finishLibraryResource = (stage: string, size: number | null) =>
  withModule("setting", () => libraryStorageCommands.finishResource.call(stage, size));
export const resolveLibraryResource = (
  reference: string,
  scope: LibraryFileScope | undefined = currentCommandScope()
) => withModule("setting", () => libraryStorageCommands.resolveResource.call(reference, scope));
export const previewLinkedMedia = (filename: string, context: LibraryFileContext) =>
  withModule("setting", () => libraryStorageCommands.linkedMedia.call(filename, context));
export const prepareHtmlPreview = (filename: string, context: LibraryFileContext) =>
  withModule("setting", () => libraryStorageCommands.previewHtml.call(filename, context));
export const releaseHtmlPreview = (url: string) =>
  withModule("setting", () => libraryStorageCommands.releaseHtml.call(url));
export const openAttachmentCopy = (
  filename: string,
  name: string,
  context: LibraryFileContext,
  action: AttachmentCopyAction
) =>
  withModule("setting", () =>
    libraryStorageCommands.openCopy.call(filename, name, context, action)
  );
export const getRemoteResourceMapping = (
  url: string,
  scope: LibraryFileScope | undefined = currentCommandScope()
) => withModule("setting", () => libraryStorageCommands.remoteCached.call(url, scope));
export const rememberRemoteResource = (
  url: string,
  filename: string,
  scope: LibraryFileScope | undefined = currentCommandScope()
) => withModule("setting", () => libraryStorageCommands.rememberRemote.call(url, filename, scope));

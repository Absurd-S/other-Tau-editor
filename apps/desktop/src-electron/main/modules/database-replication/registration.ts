import { prepareLegacyLearningResources } from "../content-runtime/learning-resource-input";
import { prepareLegacyQuestionText } from "../content-runtime/question-input";
import { mainReplicaBootstrapPreparation } from "@tau/database-replication/main/preparation";
import { rememberMainReplicaProfile } from "@tau/database-replication/main/profile-material";
import { prepareLegacyTableResources } from "../content-runtime/table-input";
import { prepareAssistantOrigin } from "../task-assistant/ownership";
import type Database from "better-sqlite3";
import {
  requireCurrentReplicaRegistration,
  type ReplicaRegistration,
  type ReplicaRegistrations,
} from "@tau/database-replication/registration";
import {
  assertMainReplicaRegistration,
  inspectMainReplicaRegistration,
  observeMainReplicaRegistration,
  requestMainReplicaRegistrationObservation,
  type MainReplicaEnrollment,
} from "@tau/database-replication/main/registration";
import type { TableDefinition, TablePolicy } from "@tau/db-schema/replication";
import type { DesktopReplicaHost, DesktopReplicaRegistration } from "./host";
import { replicaDatabasePhysicalConnection } from "./managed";
import { requireMainReplicationPolicies } from "@tau/db-schema/main-replication";
import {
  prepareLegacyPdfAnnotations,
  prepareLegacyPdfBookmarks,
  prepareLegacyPdfSources,
  prepareLegacyMediaSessionLogs,
} from "./prepare-pdf-sources";
import {
  replicaFilePreparation,
  prepareLegacyFileSources,
} from "../content-runtime/file-source-input";
import {
  inlineDocumentPreparation,
  prepareLegacyDescriptions,
} from "../content-runtime/inline-input";
import { setImmediate } from "node:timers/promises";

export async function requestDesktopReplicaRegistration(input: {
  readonly database: Database.Database;
  readonly generation: string;
  readonly enrollment: MainReplicaEnrollment;
  readonly registrations: ReplicaRegistrations;
  readonly check: () => void;
  readonly policies?: (
    catalog: readonly TableDefinition[]
  ) => Readonly<Record<string, TablePolicy>>;
}): Promise<ReplicaRegistration> {
  const database = replicaDatabasePhysicalConnection(input.database);
  input.check();
  const cookie = database.pragma("schema_version", { simple: true });
  const check = () => {
    input.check();
    if (database.pragma("schema_version", { simple: true }) !== cookie)
      throw new Error("REPLICA_PROFILE_CHANGED: 登记期间资料库结构已变化，原材料保留");
  };
  const observation = observeMainReplicaRegistration(database, input.generation);
  const policies = (input.policies ?? requireMainReplicationPolicies)(observation.catalog);
  if (
    input.enrollment.initialization === "create" &&
    !observation.hasReplicaMaterial &&
    policies.task_assistant_operation &&
    (policies.task_assistant_operation.scope ?? "fact") === "fact"
  )
    prepareAssistantOrigin(database, input.generation);

  if (
    input.enrollment.initialization === "create" &&
    !observation.hasReplicaMaterial &&
    observation.sourceId
  ) {
    mainReplicaBootstrapPreparation(observation.sourceId, policies)?.run(database, check);
    if (
      policies.vibe_learning_resources &&
      (policies.vibe_learning_resources.scope ?? "fact") === "fact"
    )
      await prepareLegacyLearningResources(input.database, observation.sourceId, check);
    for (const table of ["flashcards", "vl_quiz_item"] as const)
      if (policies[table] && (policies[table].scope ?? "fact") === "fact")
        await prepareLegacyQuestionText(input.database, table, observation.sourceId, check);
    for (const table of ["project", "database_item", "vibe_learning_project"] as const)
      if (policies[table] && (policies[table].scope ?? "fact") === "fact")
        await prepareLegacyDescriptions(input.database, table, observation.sourceId, check);
    if (
      policies.data_tables &&
      (policies.data_tables.scope ?? "fact") === "fact" &&
      policies.resource_blobs
    )
      await prepareLegacyTableResources(input.database, observation.sourceId, check);
    for (const table of [
      "diary_entries",
      "articles",
      "video_notes",
      "audio_note_sources",
      "web_link",
      "transcriptions",
      "resource_sync_blacklist",
    ] as const)
      if (policies[table] && (policies[table].scope ?? "fact") === "fact")
        await prepareLegacyFileSources(input.database, table, observation.sourceId, check);
    if (
      policies.whiteboard_documents &&
      (policies.whiteboard_documents.scope ?? "fact") === "fact" &&
      policies.resource_blobs &&
      (policies.resource_blobs.scope ?? "fact") === "fact"
    ) {
      const { default: databaseModule } = await import("../database");
      const name = [...databaseModule.databases].find(
        ([, connection]) => replicaDatabasePhysicalConnection(connection) === database
      )?.[0];
      if (!name) throw new Error("白板旧资源所属资料库未连接");
      const { default: whiteboards } = await import("../whiteboard-documents");
      const service = await whiteboards.forLibrary(name);
      for (const row of database
        .prepare("SELECT document_id,state FROM whiteboard_documents ORDER BY document_id")
        .all() as { document_id: string; state: Uint8Array }[]) {
        await service.prepareResources(input.database, row.document_id, row.state, {
          force: true,
          historical: true,
          check,
        });
        await setImmediate();
        check();
      }
    }
    if (
      policies.pdfs &&
      (policies.pdfs.scope ?? "fact") === "fact" &&
      database.prepare("SELECT 1 FROM pdfs LIMIT 1").get()
    ) {
      const preparation = replicaFilePreparation(input.database, check);
      let after: string | undefined;
      while (true) {
        const page = await prepareLegacyPdfSources(database, {
          ...preparation,
          source: observation.sourceId,
          after,
        });
        if (!page.hasMore) break;
        after = page.after;
        await setImmediate();
      }
    }
    if (policies.pdf_bookmarks && (policies.pdf_bookmarks.scope ?? "fact") === "fact") {
      while (prepareLegacyPdfBookmarks(database, { source: observation.sourceId, check }).hasMore) {
        await setImmediate();
        check();
      }
    }
    if (policies.pdf_annotations && (policies.pdf_annotations.scope ?? "fact") === "fact")
      await prepareLegacyPdfAnnotations(database, {
        source: observation.sourceId,
        access: inlineDocumentPreparation(input.database, check),
      });
    if (
      policies.chat_session_records &&
      policies.chat_session &&
      (policies.chat_session_records.scope ?? "fact") === "fact" &&
      (policies.chat_session.scope ?? "fact") === "fact" &&
      database
        .prepare(
          "SELECT 1 FROM chat_session WHERE scope IN ('pdf-chat','audio-note-chat','video-note-chat') LIMIT 1"
        )
        .get()
    )
      await prepareLegacyMediaSessionLogs(database, {
        ...replicaFilePreparation(input.database, check),
        source: observation.sourceId,
      });
  }
  const registration = await requestMainReplicaRegistrationObservation(
    observeMainReplicaRegistration(database, input.generation),
    input.registrations,
    input.enrollment,
    () => policies,
    check
  );
  check();
  assertMainReplicaRegistration(database, registration);
  return registration;
}

export async function restoreDesktopReplicaRegistration(input: {
  readonly name: string;
  readonly database: Database.Database;
  readonly generation: string;
  readonly registrations: ReplicaRegistrations;
  readonly host: DesktopReplicaHost;
  readonly provider: (
    registration: ReplicaRegistration,
    signal: AbortSignal
  ) => ReturnType<DesktopReplicaRegistration["provider"]>;
  readonly resourceDirectory: string;
  readonly assertCurrentSchema: () => void;
  readonly policies?: DesktopReplicaRegistration["policies"];
}): Promise<boolean> {
  const database = replicaDatabasePhysicalConnection(input.database);
  const inspected = await inspectMainReplicaRegistration(
    database,
    input.generation,
    input.registrations,
    input.policies
  );
  if (!inspected) return false;
  input.assertCurrentSchema();
  rememberMainReplicaProfile(database, inspected.profile);
  let registration = inspected.registration;
  const current = async () => {
    const saved = await requireCurrentReplicaRegistration(input.registrations, registration);
    registration = saved;
    return saved;
  };
  if (!inspected.initialized && registration.initialization === "join" && !registration.enabled)
    throw new Error("REPLICA_REGISTRATION_PAUSED: 首次加入已暂停，原资料与登记保留");
  input.host.register(input.name, {
    configuration: {
      source: registration.sourceId,
      epoch: registration.epoch,
      actor: registration.actor,
    },
    schemaRevision: registration.schemaRevision,
    join: registration.initialization === "join",
    policies: () => inspected.policies,
    resourceDirectory: input.resourceDirectory,
    storeOptions: { initialization: inspected.initialized ? "resume" : "create" },
    validateConnection: database => {
      assertMainReplicaRegistration(database, registration);
    },
    async ready() {
      if (!assertMainReplicaRegistration(database, registration))
        throw new Error("REPLICA_REGISTRATION_MIGRATION_REQUIRED: 登记基线未就绪，禁止发布");
      registration = await input.registrations.update(registration, { phase: "active" });
    },
    enabled: async () => (await current()).enabled,
    async provider(signal) {
      const saved = await current();
      signal.throwIfAborted();
      if (!saved.enabled) throw new Error("REPLICA_REGISTRATION_PAUSED: 同步已暂停");
      return input.provider(saved, signal);
    },
  });
  return true;
}

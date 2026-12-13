import { mainReplicaStorageTypes } from "@tau/db-schema/main-replication";
import {
  createInitialNodeDocument,
  readDocumentIdentity,
  type ContentNode,
} from "@tau/collaboration";
import { createMobileReplicaWorker } from "../../src/services/replica-worker/endpoint";
import type { WorkerReplicaOptions } from "../../src/services/replica-worker/protocol";
import type { MobileCaptureScope, ReplicaInvoke } from "../../src/services/replica-capture";
import { AutomaticReplicaSync, type ReplicaDataScope } from "@tau/database-replication/transport";
import { HttpReplicaProvider } from "@tau/database-replication/http-provider";
import { MobileReplicaResources } from "../../src/services/replica-resources";
import { prepareContentHistoryWithAccess } from "../../src/services/content-history-preparation";
import {
  ContentSaveSnapshot,
  normalizeContentStateRead,
  type ContentStateReadResponse,
} from "../../src/services/content-document-state";
import { databaseReplacementState } from "../../src/services/database-runtime";
import type { ContentDetailResponse } from "../../src/types";

export interface BusinessBrowserFixture {
  scope: MobileCaptureScope;
  options: WorkerReplicaOptions;
  relayToken: string;
  transport?: { schemaRevision: number; dataScope: ReplicaDataScope };
  synchronizeResources?: boolean;
}
let session: Awaited<ReturnType<typeof createMobileReplicaWorker>> | undefined;
let sync: AutomaticReplicaSync | undefined;
let fault: "late" | "lost" | "crash" | undefined;
let faults = 0;
let closed = false;
let notices = 0;
let historyScope: MobileCaptureScope | undefined,
  historyAfter = 0;
let historyTask: Promise<void> | undefined;
let historyPrepared = 0;
async function native<T>(input: unknown): Promise<T> {
  const response = await fetch("/replica-native", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  const reply = (await response.json()) as { result?: T; error?: string };
  if (!response.ok || reply.error)
    throw new Error(reply.error ?? `native failure ${response.status}`);
  return reply.result as T;
}
function prepareHistoryPage() {
  if (!historyScope) return Promise.resolve();
  if (historyTask) return historyTask;
  const scope = historyScope;
  const check = () => {
    if (closed || historyScope !== scope) throw new Error("history fixture scope changed");
  };
  historyTask = (async () => {
    check();
    const page = await native<{ contentIds: number[]; after: number; hasMore: boolean }>({
      action: "preparationPage",
      payload: {
        expectedDatabaseName: scope.database,
        expectedGeneration: scope.configuration.generation,
        after: historyAfter,
        limit: 4,
        pendingOnly: true,
      },
    });
    check();
    for (const id of page.contentIds) {
      const read = () =>
        native<{ detail: ContentDetailResponse; state: ContentStateReadResponse | null }>({
          action: "readContent",
          id,
        });
      let current = await read();
      check();
      if (!current.detail.documentId || !current.detail.librarySourceId)
        throw new Error("content preparation identity is absent");
      const base = await normalizeContentStateRead(current.state, {
        sourceId: current.detail.librarySourceId,
        documentId: current.detail.documentId,
      });
      check();
      if (
        !base ||
        !current.detail.stateHash ||
        base.initial ||
        base.intents?.length ||
        base.projectionRevision !== current.detail.revision
      ) {
        const context = {
          database: scope.database,
          generation: scope.configuration.generation,
          version: databaseReplacementState(scope.database).version,
        };
        let snapshot: ContentSaveSnapshot;
        if (base) snapshot = await ContentSaveSnapshot.reconcile(current.detail, context, base);
        else {
          const head = current.detail;
          if (!head.documentId || !head.librarySourceId || !head.revision || !head.contracts)
            throw new Error("content preparation projection is incomplete");
          if (head.stateHash || head.stateIntent)
            throw new Error("content preparation checkpoint is absent");
          const cached = await native({
            action: "readHistoryCache",
            id: `local:${head.librarySourceId}:${head.documentId}:${context.generation}`,
          });
          check();
          if (cached) throw new Error("content fixture must preserve and prepare existing cache");
          const doc = await createInitialNodeDocument(
            {
              sourceId: head.librarySourceId,
              documentId: head.documentId,
              revision: head.revision,
            },
            {
              title: head.documentTitle ?? "",
              content: head.content as ContentNode[],
              bannerBg: "",
              bannerPosition: "center",
            },
            head.contracts,
            { allowLocalResources: true }
          );
          try {
            const identity = readDocumentIdentity(doc);
            snapshot = ContentSaveSnapshot.capture(doc, head, context, {
              initialMetadata: {
                baselineId: identity.baselineId,
                epoch: identity.epoch,
                source: {
                  databaseName: context.database,
                  contentId: head.contentId,
                  contentCreatedAt: head.createTime,
                  librarySourceId: head.librarySourceId,
                  contentDocumentId: head.documentId,
                  projectionRevision: head.revision,
                },
              },
            });
          } finally {
            doc.destroy();
          }
        }
        const prepared = await snapshot.prepare();
        check();
        await native({
          action: "updateContent",
          payload: {
            ...prepared,
            expectedDatabaseName: scope.database,
            expectedGeneration: scope.configuration.generation,
            count: current.detail.count,
          },
        });
        check();
        current = await read();
        check();
        await snapshot.assertCommitted(current.detail);
      }
      check();
      const result = await prepareContentHistoryWithAccess(
        current.detail,
        { database: scope.database, generation: scope.configuration.generation },
        {
          readState: async () => (current.state && "state" in current.state ? current.state : null),
          readCache: id => native({ action: "readHistoryCache", id }),
          prepare: payload => native({ action: "prepareHistory", payload }),
          readResources: resourceScope =>
            native({ action: "readHistoryResources", scope: resourceScope }),
          commitResources: request => native({ action: "commitHistoryResources", request }),
          check,
        }
      );
      check();
      if (result.phase === "migration-required")
        throw new Error("history capture coverage is incomplete");
      if (result.prepared) historyPrepared++;
    }
    historyAfter = page.hasMore ? page.after : 0;
  })().finally(() => {
    historyTask = undefined;
  });
  return historyTask;
}
const transport: ReplicaInvoke = async <T>(
  command: string,
  args: { payload: unknown }
): Promise<T> => {
  const value = args.payload as Record<string, unknown>;
  const snapshots: Record<string, string> = {
    replica_storage: "storage",
    replica_snapshot_open: "snapshotOpen",
    replica_snapshot_receipt: "snapshotReceipt",
    replica_snapshot_read: "snapshotRead",
    replica_snapshot_release: "snapshotRelease",
  };
  if (snapshots[command]) return native({ action: snapshots[command], payload: value });
  if (command === "replica_changeset_transfer")
    return native({ action: "bootstrapStream", payload: value });
  if (command === "library_resource") return native({ action: "libraryResource", payload: value });
  if (command === "replica_pdf_sessions") return native({ action: "pdfSessions", request: value });
  if (command === "replica_capture_observe") await prepareHistoryPage();
  if (command === "replica_endpoint") {
    const request = value.request as { command: string };
    const mode = request.command === "commit" ? fault : undefined;
    if (mode) {
      fault = undefined;
      faults++;
    }
    if (mode === "late")
      await native({
        action: "business",
        kind: "statement",
        sql: "UPDATE todo_item SET sort_index=sort_index+1 WHERE title LIKE '手机父任务 %'",
      });
    const result = await native<T>({
      action: "endpoint",
      payload: args.payload,
      crashAfter: mode === "crash",
    });
    if (mode === "lost") throw new Error("business receive acknowledgement lost");
    return result;
  }
  const names: Record<string, string> = {
    replica_bootstrap_observe: "bootstrapObserve",
    replica_bootstrap_commit: "bootstrapCommit",
    replica_capture_registration: "registration",
    replica_capture_extend: "extendCapture",
    replica_capture_observe: "observe",
    replica_capture_snapshot: "snapshot",
    replica_capture_inverse: "inverse",
    replica_capture_tail: "tail",
    replica_capture_commit: "convert",
  };
  const action = names[command];
  if (!action) throw new Error(`unexpected business capture command: ${command}`);
  return native<T>(
    action === "tail"
      ? { action, request: value }
      : action === "snapshot"
        ? { action }
        : {
            action,
            ...(action === "observe" || action === "registration" || action === "bootstrapObserve"
              ? { scope: value }
              : value),
          }
  );
};
const mobileBusiness = {
  async activate(input: Pick<BusinessBrowserFixture, "scope" | "options">) {
    const started = performance.now();
    const worker = await createMobileReplicaWorker(
      input.scope,
      { ...input.options, bootstrap: "create" },
      () => undefined,
      transport
    );
    const activated = performance.now();
    await worker.close();
    return { activateMs: activated - started, closeMs: performance.now() - activated };
  },
  async open(fixture: BusinessBrowserFixture) {
    historyScope =
      mainReplicaStorageTypes(fixture.options.policies).includes("content") &&
      fixture.options.policies.content_history_versions?.scope !== "local"
        ? structuredClone(fixture.scope)
        : undefined;
    session = await createMobileReplicaWorker(
      fixture.scope,
      fixture.options,
      () => {
        if (closed) throw new Error("business browser closed");
      },
      transport
    );
    session.endpoint.onCommitted(() => {
      notices++;
    });
    const provider = new HttpReplicaProvider(location.origin, fixture.relayToken);
    const resources = fixture.synchronizeResources
      ? new MobileReplicaResources(
          fixture.scope,
          session.endpoint,
          provider,
          () => {
            if (closed) throw new Error("business resources closed");
          },
          transport
        )
      : undefined;
    sync = new AutomaticReplicaSync(
      session.endpoint,
      provider,
      fixture.transport?.schemaRevision ?? 1,
      600000,
      resources && (() => resources.sync()),
      fixture.transport?.dataScope
    );
    await sync.start();
  },
  async flush() {
    if (!sync) throw new Error("business sync absent");
    await sync.flush();
  },
  async rows(sql: string) {
    if (!session) throw new Error("business session absent");
    return session.endpoint.rows(sql);
  },
  arm(mode: typeof fault) {
    fault = mode;
  },
  async diagnostics() {
    return {
      worker: await session?.diagnostics(),
      faults,
      notices,
      status: sync?.status,
      historyPrepared,
    };
  },
  async close() {
    closed = true;
    await sync?.stop();
    await session?.close();
  },
};
declare global {
  interface Window {
    mobileBusiness: typeof mobileBusiness;
  }
}
window.mobileBusiness = mobileBusiness;

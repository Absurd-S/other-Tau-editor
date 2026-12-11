import { auditMainReplicationCatalog } from "@tau/db-schema/main-replication";
import type DatabaseType from "better-sqlite3";
import Database from "better-sqlite3";
import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { prepareContentContract } from "@tau/db-schema/content-contracts";
import type { ReplicaCheckpoint, TablePolicy, TableDefinition } from "@tau/db-schema/replication";
import { ensureMainSchema, initializeReplicaMainSchema } from "../../main/modules/main-schema";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { ReplicaStore } from "@tau/database-replication/store";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { noteValidationPolicies } from "../../main/modules/database-replication/content-validation";
import { contentReplicaProjection } from "../../main/modules/database-replication/content-projection";
import { mainReplicaStoreOptions } from "@tau/database-replication/main/storage";
import type { ReplicaResourceDownloadMode } from "@tau/database-replication/schedule";
import { desktopMainReplicaStoreOptions } from "../../main/modules/database-replication/main-storage";
import SCHEMA_REVISION from "@tau/db-schema/schema/main-version.json";
import { desktopReplicaCodecs } from "../../main/modules/database-replication/codecs";
import { managedReplicaDatabase } from "../../main/modules/database-replication/managed";
import { ReplicaResourceFiles as ResourceFiles } from "../../main/modules/database-replication/resource-files";
import {
  AutomaticReplicaSync,
  type ReplicaObjectProvider,
} from "@tau/database-replication/transport";
import { CollaborationLocalStore } from "../../main/modules/collaboration/local-store";
import { CollaborationAssetService } from "../../main/modules/collaboration/asset-service";
import { createLocalContentRuntime } from "../../main/modules/content-runtime/composition";
import { ContentIdentityTable } from "@tau/database-replication/main/entity-identities";
import CardTable from "../../main/modules/tables/card";
import { unregisterContentSession } from "../../main/modules/collaboration/content-sessions";
import agentSchema from "@tau/db-schema/schema/content-agent.sql?raw";
import { prepareReplicaContentInput } from "../../main/modules/content-runtime/resource-input";

export interface ResourceRuntimeHost {
  directory: string;
  databases: Map<string, DatabaseType.Database>;
  resources: Map<string, ResourceFiles>;
}
export function completeProjectReferences(
  declaration: Record<string, TablePolicy>,
  catalog: readonly TableDefinition[],
  names: readonly string[]
) {
  const declared = auditMainReplicationCatalog(catalog).policies;
  const pending = [...names];
  const inspected = new Set<string>();
  while (pending.length) {
    const name = pending.pop()!;
    if (inspected.has(name)) continue;
    inspected.add(name);
    const policy = declaration[name]!;
    const targets = [
      ...(policy.references ?? []).flatMap(reference =>
        reference.variants
          ? Object.values(reference.variants).filter((value): value is string => value !== null)
          : [reference.targetTable]
      ),
      ...Object.values(policy.codecReferences ?? {}).flatMap(references =>
        references.map(reference => reference.targetTable)
      ),
      ...(policy.codecGroups ?? []).flatMap(
        group => group.references?.map(reference => reference.targetTable) ?? []
      ),
      ...Object.values(policy.jsonReferences ?? {}).flatMap(references =>
        references.flatMap(reference =>
          reference.variants
            ? Object.values(reference.variants).filter((value): value is string => value !== null)
            : [reference.targetTable]
        )
      ),
    ];
    for (const target of targets) {
      if ((declaration[target]?.scope ?? "fact") === "local")
        declaration[target] = declared[target]!;
      pending.push(target);
    }
  }
  if ((declaration.whiteboard_documents?.scope ?? "fact") === "fact")
    for (const table of ["whiteboard_document_pages", "whiteboard_entity_relations"])
      declaration[table] = declared[table]!;
}

export function contentResourceFixture(
  host: ResourceRuntimeHost,
  cleanup: (() => void | Promise<void>)[],
  includeHistory = false,
  fullLibrary = false,
  resourceDownloadMode: ReplicaResourceDownloadMode = "on-demand"
) {
  const namespace = { source: "content-resources", epoch: "epoch" };
  const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
  function ordinary(db: Database.Database) {
    return new Proxy(db, {
      get(target, key) {
        if (key === "prepare") return (sql: string) => target.prepare(sql).safeIntegers(false);
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }
  async function peer(
    root: string,
    actor: string,
    provider: ReplicaObjectProvider,
    checkpoint?: ReplicaCheckpoint,
    fullReplay = false,
    seed?: (db: Database.Database) => void,
    additionalPolicies: Readonly<Record<string, TablePolicy>> = {}
  ) {
    const directory = join(root, actor);
    mkdirSync(join(directory, "resources"), { recursive: true });
    const database = new Database(join(directory, "main.db"));
    if (fullLibrary && checkpoint) initializeReplicaMainSchema(database, `fixture-${actor}`);
    else ensureMainSchema(database);
    if (!checkpoint && !database.prepare("SELECT 1 FROM replica_state").get())
      ContentIdentityTable.establishBaseline(database);
    seed?.(database);
    const declaration = {
      ...(fullLibrary
        ? auditMainReplicationCatalog(readReplicationCatalog(database)).policies
        : noteValidationPolicies(readReplicationCatalog(database), includeHistory, true)),
      ...additionalPolicies,
    };
    if (Object.keys(additionalPolicies).length)
      completeProjectReferences(
        declaration,
        readReplicationCatalog(database),
        Object.keys(additionalPolicies)
      );
    const store = await ReplicaStore.open(
      new ReplicaDriver({}, database),
      { ...namespace, actor },
      declaration,
      checkpoint,
      undefined,
      desktopReplicaCodecs,
      {
        ...(fullLibrary
          ? desktopMainReplicaStoreOptions(declaration)
          : mainReplicaStoreOptions(declaration, { content: contentReplicaProjection })),
        eventWindow: fullReplay ? false : undefined,
      }
    );
    store.reconcile();
    const db = ordinary(managedReplicaDatabase(store)),
      name = actor;
    host.databases.set(name, db);
    const files = new ResourceFiles(store, join(directory, "replica-resources"), provider);
    host.resources.set(name, files);
    const cache = new CollaborationLocalStore(join(directory, "local-content"), "content.db");
    cache.db.exec(agentSchema);
    const assets = new CollaborationAssetService(cache, directory, async () => {
      throw new Error("local runtime requires no room identity");
    });
    const runtime = createLocalContentRuntime(cache, assets);
    const sync = new AutomaticReplicaSync(
      store,
      provider,
      fullLibrary ? SCHEMA_REVISION : 1,
      60000,
      (check, context) => files.sync(check, 16, context)
    );
    sync.configure({ ...sync.configuration, resourceDownloadMode });
    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      await sync.stop();
      runtime.shutdown();
      for (const session of runtime.sessions.values()) {
        unregisterContentSession(session);
        session.awareness.destroy();
        session.doc.destroy();
      }
      runtime.sessions.clear();
      if (cache.db.open) cache.db.close();
      if (database.open) store.close();
      if (host.databases.get(name) === db) host.databases.delete(name);
      if (host.resources.get(name) === files) host.resources.delete(name);
    };
    cleanup.push(close);
    return { store, db, name, files, cache, runtime, sync, directory, close };
  }
  async function contracts() {
    const image = await prepareContentContract("tau.image", {
        type: "image",
        dataVersion: 1,
        kind: "block",
        isVoid: true,
        resources: [{ path: "url", kind: "image", preview: "previewUrl" }],
      }),
      paragraph = await prepareContentContract("tau.paragraph", {
        type: "paragraph",
        dataVersion: 1,
        kind: "block",
      });
    return { image, paragraph };
  }
  async function create(source: Awaited<ReturnType<typeof peer>>, path: string) {
    const { image, paragraph } = await contracts();
    host.directory = source.directory;
    const nodes = [
      {
        type: "image" as const,
        collabId: "image",
        tauContract: image.id,
        url: path,
        untyped: path,
        children: [{ type: "formatted" as const, text: "" }],
      },
      {
        type: "paragraph" as const,
        collabId: "paragraph",
        tauContract: paragraph.id,
        children: [{ type: "formatted" as const, text: "共同正文" }],
      },
    ];
    const input = {
      tags: [],
      isTop: false,
      count: 4,
      content: nodes,
      contracts: { [image.id]: image.contract, [paragraph.id]: paragraph.contract },
    };
    const card = CardTable.createCard(
      source.db,
      await prepareReplicaContentInput(source.db, input)
    );
    const opened = await source.runtime.open(
      { db: source.db, name: source.name },
      { contentId: card.contentId }
    );
    return { card, session: source.runtime.requireSession(opened.documentId) };
  }
  function documentId(source: Awaited<ReturnType<typeof peer>>, content: number) {
    return String(
      source.db
        .prepare("SELECT document_id FROM content_documents WHERE content_id=?")
        .pluck()
        .get(content)
    );
  }
  function localContent(source: Awaited<ReturnType<typeof peer>>, document: string) {
    return Number(
      source.db
        .prepare("SELECT content_id FROM content_documents WHERE document_id=?")
        .pluck()
        .get(document)
    );
  }

  return { peer, create, documentId, localContent, hash, namespace, ordinary, contracts };
}

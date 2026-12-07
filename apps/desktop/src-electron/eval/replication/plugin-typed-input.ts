import { expect } from "vitest";
import type Database from "better-sqlite3";
import type { Descendant } from "slate";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { prepareContentContract } from "@tau/db-schema/content-contracts";
import * as Y from "yjs";
import { readNodeDocument, type ContentNode } from "@tau/collaboration";
import { readPluginStorageDeclaration } from "@tau/db-schema/plugin-storage";
import type { ReplicaStore } from "@tau/database-replication/store";
import PluginEntityTable from "../../main/modules/tables/plugin-entity";
import PluginDataTable from "../../main/modules/tables/plugin-data";
import { CollaborationLocalStore } from "../../main/modules/collaboration/local-store";
import { captureLibraryHistory } from "../../main/modules/content-runtime/library-history";
import { HistoryResourceSets } from "../../main/modules/content-runtime/history-resources";
import { managedReplicaDatabase } from "../../main/modules/database-replication/managed";
import { establishCreatedBody, ordinary } from "./table-reference-fixture";

interface Entity {
  id: string;
  revision: string;
  contentRef: string;
}
interface StoredEntity {
  id: number;
  content_id: number;
  meta: string;
  title: string;
  content: string;
}

export async function pluginTypedInputs(input: {
  directory: string;
  native: Database.Database;
  desktop: ReplicaStore;
  request<T>(value: Record<string, unknown>): Promise<T>;
  flush(): Promise<void>;
  resource: string;
}) {
  const pluginId = "capture-business",
    kind = "typed-body";
  const scope = { databaseName: "desktop", pluginId };
  const declaration = readPluginStorageDeclaration({
    version: 1,
    references: [{ path: ["parent"], kind: "plugin-entity" }],
    resources: [{ path: "asset", kind: "file" }],
  });
  const storage = { [kind]: declaration };
  const paragraph = await prepareContentContract("test.plugin-paragraph", {
    type: "paragraph",
    dataVersion: 1,
    kind: "block",
    isVoid: false,
  });
  const attachment = await prepareContentContract("test.plugin-file", {
    type: "file-attachment",
    dataVersion: 1,
    kind: "block",
    isVoid: true,
    resources: [{ path: "filePath", kind: "file" }],
  });
  const contracts = { [paragraph.id]: paragraph.contract, [attachment.id]: attachment.contract };
  const body = (text: string) => {
    const content: ContentNode[] = [
      { type: "paragraph", tauContract: paragraph.id, children: [{ type: "formatted", text }] },
      {
        type: "file-attachment",
        tauContract: attachment.id,
        filePath: input.resource,
        fileName: "压力附件.bin",
        uuid: randomUUID(),
        isLocal: true,
        children: [{ type: "formatted", text: "" }],
      },
    ];
    return { content: content as Descendant[], contracts };
  };
  const plans = Array.from({ length: 6 }, (_, group) => ({
    round: group * 4,
    nativeKey: `typed-native-${group}`,
    desktopKey: `typed-desktop-${group}`,
    nativeText: `插件原生创建 ${group}`,
    desktopText: `插件桌面创建 ${group}`,
    editedText: `插件真实正文编辑 ${group}`,
    deletedAt: group % 2 === 0 ? "native" : "desktop",
    resource: input.resource,
  }));
  writeFileSync(
    join(input.directory, "typed-input-expectations.json"),
    JSON.stringify(
      {
        recordedBeforeBusinessWrites: true,
        pluginId,
        kind,
        storage: declaration,
        plans,
      },
      null,
      2
    )
  );
  const cache = new CollaborationLocalStore(join(input.directory, "typed-history"));
  const managed = ordinary(managedReplicaDatabase(input.desktop));
  const samples = new Map<
    string,
    { documentId: string; key: string; states: { hash: string; content: ContentNode[] }[] }
  >();
  let collisions = 0,
    restores = 0,
    deniedLegacyWrites = 0;
  const view = (db: Database.Database, key: string) => {
    const row = db
      .prepare(
        "SELECT e.id,e.content_id,e.meta,e.title,c.content FROM plugin_entities e JOIN contents c ON c.id=e.content_id WHERE e.plugin_id=? AND e.key=?"
      )
      .safeIntegers(false)
      .get(pluginId, key) as StoredEntity | undefined;
    if (!row) throw new Error("typed plugin entity absent");
    return row;
  };
  const entity = (id: number) =>
    input.request<Entity>({
      action: "business",
      kind: "readPluginEntity",
      pluginId,
      request: { method: "entity.get", id: String(id) },
    });
  const own = <T>(request: Record<string, unknown>) =>
    input.request<T>({ action: "business", kind: "pluginOwn", pluginId, request });
  const record = (key: string, expected: string) => {
    const row = view(input.native, key);
    const state = input.native
      .prepare(
        "SELECT d.document_id,s.state_hash,s.state FROM content_documents d JOIN content_document_states s USING(content_id) WHERE d.content_id=?"
      )
      .get(row.content_id) as
      | { document_id: string; state_hash: string; state: Buffer }
      | undefined;
    if (!state) throw new Error("typed plugin state absent");
    expect(JSON.stringify(JSON.parse(row.content))).toContain(expected);
    const sample = samples.get(state.document_id) ?? {
      documentId: state.document_id,
      key,
      states: [],
    };
    if (!sample.states.some(value => value.hash === state.state_hash)) {
      const doc = new Y.Doc({ gc: false });
      try {
        Y.applyUpdate(doc, state.state);
        sample.states.push({ hash: state.state_hash, content: readNodeDocument(doc).content });
      } finally {
        doc.destroy();
      }
    }
    samples.set(state.document_id, sample);
  };
  return {
    async step(round: number) {
      const plan = plans.find(plan => plan.round === round);
      if (!plan) return;
      const id = Number(await input.request<string>({ action: "business", kind: "pluginReserve" }));
      const localId = PluginEntityTable.reserveId(managed, scope);
      if (id === localId) collisions++;
      const local = managed.transaction(() => {
        PluginEntityTable.consumeReservation(managed, pluginId, localId);
        return PluginEntityTable.insertResolved(
          managed,
          pluginId,
          { kind, key: plan.desktopKey, title: plan.desktopKey, meta: {}, storage: declaration },
          body(plan.desktopText),
          localId
        );
      })();
      await establishCreatedBody(input.desktop, local.contentId, { allowLocalResources: true });
      const localState = managed
        .prepare(
          "SELECT document_id,state_hash FROM content_documents JOIN content_document_states USING(content_id) WHERE content_id=?"
        )
        .get(local.contentId) as { document_id: string; state_hash: string };
      captureLibraryHistory(managed, cache, localState.document_id, false, undefined, {
        contentId: local.contentId,
        stateHash: localState.state_hash,
      });
      expect(new HistoryResourceSets(managed).prepare(localState.document_id)).toBe(true);
      const initial = body(plan.nativeText);
      await own<Entity>({
        method: "entity.create",
        id: String(id),
        input: { kind, key: plan.nativeKey, title: plan.nativeKey, meta: {}, storage: declaration },
        content: { nodes: initial.content, contracts, count: plan.nativeText.length },
      });
      await input.flush();
      record(plan.nativeKey, plan.nativeText);
      record(plan.desktopKey, plan.desktopText);
      const childKey = plan.deletedAt === "native" ? plan.nativeKey : plan.desktopKey;
      const parentKey = plan.deletedAt === "native" ? plan.desktopKey : plan.nativeKey;
      const child = view(input.native, childKey),
        parent = view(input.native, parentKey);
      const current = await entity(child.id);
      const events = input.native.prepare("SELECT count(*) FROM replica_events").pluck().get();
      await expect(
        own({
          method: "entity.update",
          id: current.id,
          expectedRevision: current.revision,
          patch: { title: "legacy write refused" },
        })
      ).rejects.toThrow("PLUGIN_STORAGE_DECLARATION_REQUIRED");
      expect(input.native.prepare("SELECT count(*) FROM replica_events").pluck().get()).toBe(
        events
      );
      deniedLegacyWrites++;
      appendFileSync(
        join(input.directory, "typed-action-inputs.jsonl"),
        JSON.stringify({
          round,
          key: childKey,
          parentKey,
          literal: parent.id,
          resource: input.resource,
        }) + "\n"
      );
      await own({
        method: "entity.update",
        id: current.id,
        expectedRevision: current.revision,
        patch: { meta: { parent: String(parent.id), literal: parent.id, asset: input.resource } },
        storage,
      });
      const remote = view(managed, childKey);
      PluginEntityTable.update(managed, {
        ...scope,
        id: remote.id,
        patch: { title: `并发插件标题 ${round}` },
        storage,
      });
      await input.flush();
      for (const db of [input.native, managed]) {
        const child = view(db, childKey),
          parent = view(db, parentKey),
          meta = JSON.parse(child.meta);
        expect(child.title).toBe(`并发插件标题 ${round}`);
        expect(meta.parent).toBe(String(parent.id));
        expect(meta.literal).toBe(view(input.native, parentKey).id);
        expect(meta.asset).toBe(input.resource);
      }
      const head = await input.request<{
        detail: { revision: string; content: ContentNode[] };
      }>({
        action: "readContent",
        id: child.content_id,
      });
      const edited = structuredClone(head.detail.content),
        leaf = edited[0]?.children?.[0];
      if (!leaf || typeof leaf.text !== "string") throw new Error("plugin paragraph absent");
      leaf.text = plan.editedText;
      await input.request({
        action: "business",
        kind: "plugin",
        request: {
          method: "content",
          ref: current.contentRef,
          expectedRevision: head.detail.revision,
          nodes: edited,
          contracts,
          count: plan.editedText.length,
        },
      });
      await input.flush();
      record(childKey, plan.editedText);
      if (plan.deletedAt === "native") {
        const current = await entity(view(input.native, childKey).id);
        await own({
          method: "entity.delete",
          id: current.id,
          expectedRevision: current.revision,
          storage,
        });
      } else
        PluginEntityTable.remove(managed, { ...scope, id: view(managed, childKey).id, storage });
      await input.flush();
      const target = plan.deletedAt === "native" ? managed : input.native;
      expect(
        target
          .prepare("SELECT count(*) FROM plugin_entities WHERE plugin_id=? AND key=?")
          .pluck()
          .get(pluginId, childKey)
      ).toBe(0);
      const operation = target
        .prepare(
          "SELECT id,payload FROM plugin_operations WHERE plugin_id=? AND entity='plugin-entity' AND action='delete' AND json_extract(payload,'$.row.key')=?"
        )
        .safeIntegers(false)
        .get(pluginId, childKey) as { id: number; payload: string };
      appendFileSync(
        join(input.directory, "typed-restore-inputs.jsonl"),
        JSON.stringify({ round, payload: operation.payload }) + "\n"
      );
      if (plan.deletedAt === "native")
        PluginDataTable.restore(managed, { ...scope, id: operation.id });
      else await input.request({ action: "business", kind: "restore", id: operation.id });
      await input.flush();
      restores++;
      for (const db of [input.native, managed]) {
        expect(JSON.stringify(JSON.parse(view(db, childKey).content))).toContain(plan.editedText);
        expect(JSON.parse(view(db, childKey).meta).parent).toBe(String(view(db, parentKey).id));
        const state = db
          .prepare("SELECT document_id FROM content_documents WHERE content_id=?")
          .pluck()
          .get(view(db, childKey).content_id);
        expect(
          Number(
            db
              .prepare(
                "SELECT count(*) FROM content_history_versions v JOIN content_history_resources r ON r.version_id=v.id WHERE v.document_id=? AND EXISTS(SELECT 1 FROM json_each(r.data,'$.resources') WHERE value=?)"
              )
              .pluck()
              .get(state, input.resource.slice(13))
          )
        ).toBeGreaterThan(0);
      }
      expect(
        JSON.parse(
          target
            .prepare("SELECT payload FROM plugin_operations WHERE id=?")
            .pluck()
            .get(operation.id) as string
        )
      ).toEqual({
        ...JSON.parse(operation.payload),
        restoredRow: { id: view(target, childKey).id },
      });
    },
    summary() {
      expect(collisions).toBeGreaterThan(0);
      expect(restores).toBe(plans.length);
      expect(deniedLegacyWrites).toBe(plans.length);
      expect(samples.size).toBe(plans.length * 2);
      return { plans, samples: [...samples.values()], collisions, restores, deniedLegacyWrites };
    },
    close() {
      cache.db.close();
    },
  };
}

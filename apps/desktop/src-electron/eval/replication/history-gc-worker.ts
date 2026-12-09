import { expect } from "vitest";
import type Database from "better-sqlite3";
import type { Page } from "@playwright/test";
import { join } from "node:path";
import { appendFileSync, writeFileSync } from "node:fs";
import * as Y from "yjs";
import { NodeTree, readNodeDocument, createNodeDocument } from "@tau/collaboration";
import { prepareContentContract } from "@tau/db-schema/content-contracts";
import { canonicalJson } from "@tau/db-schema/replication";
import type { ReplicaStore } from "@tau/database-replication/store";
import {
  AutomaticReplicaSync,
  type ReplicaObjectProvider,
} from "@tau/database-replication/transport";
import { ReplicaFactGcChannel } from "@tau/database-replication/fact-gc-channel";
import { replicaLocalFactGcPlans } from "@tau/database-replication/resource-gc-fence";
import {
  ReplicaHistoryGcEndpoint,
  replicaHistoryGcPorts,
} from "@tau/database-replication/main/history-gc-endpoint";
import {
  inspectReplicaHistoryGc,
  transitionReplicaHistoryGc,
} from "@tau/database-replication/main/history-gc-participant";
import CardTable from "../../main/modules/tables/card";
import { ContentDocumentTable } from "../../main/modules/tables/content-document";
import { ContentDocumentStateTable } from "../../main/modules/tables/content-document-state";

export async function seedWorkerHistoryGc(db: Database.Database) {
  const paragraph = await prepareContentContract("tau.paragraph", {
      type: "paragraph",
      dataVersion: 1,
      kind: "block",
    }),
    content = [
      {
        type: "paragraph" as const,
        tauContract: paragraph.id,
        children: [{ type: "formatted" as const, text: "起点" }],
      },
    ],
    card = CardTable.createCard(db, {
      tags: [],
      isTop: false,
      count: 2,
      content,
      contracts: { [paragraph.id]: paragraph.contract },
    });
  const source = ContentDocumentTable.read(db, card.contentId);
  if (!source) throw new Error("fixture document absent");
  const doc = await createNodeDocument(
      { documentId: source.documentId, baselineId: "history-gc-worker", epoch: 1 },
      { title: "", bannerBg: "", bannerPosition: "center", content: source.content },
      source.contracts
    ),
    tree = new NodeTree(doc),
    states: string[] = [];
  try {
    const node = tree.snapshot()[0];
    if (!node?.collabId) throw new Error("fixture paragraph absent");
    let vector = Y.encodeStateVector(doc);
    for (const [at, text] of ["", "旧编辑", "检查点", "当前编辑"].entries()) {
      if (text)
        tree.insertText(
          String(node.collabId),
          at === 1 ? 2 : at === 2 ? 5 : 8,
          text,
          "history-gc-fixture"
        );
      const state = Y.encodeStateAsUpdate(doc, at % 2 ? vector : undefined);
      vector = Y.encodeStateVector(doc);
      states.push(Buffer.from(state).toString("hex"));
      db.prepare(
        "INSERT INTO content_history_versions(id,document_id,version_key,sequence,previous_id,checkpoint,metadata,state) VALUES(?,?,?,-1,?,?,?,?)"
      ).run(
        canonicalJson([source.documentId, `gc-v${at}`]),
        source.documentId,
        `gc-v${at}`,
        at ? canonicalJson([source.documentId, `gc-v${at - 1}`]) : null,
        at % 2 ? 0 : 1,
        canonicalJson({
          kind: at ? "edit" : "baseline",
          time: 10 + at,
          sealed: true,
          operationId: `gc-edit-${at}`,
        }),
        state
      );
    }
    const value = readNodeDocument(doc);
    db.transaction(() => {
      ContentDocumentTable.commit(
        db,
        card.contentId,
        { documentId: source.documentId, content: value.content, contracts: source.contracts },
        { expectedRevision: source.revision, projection: true, count: 12 }
      );
      const current = ContentDocumentTable.read(db, card.contentId);
      if (!current) throw new Error("fixture projection absent");
      const state = ContentDocumentStateTable.capture(doc);
      ContentDocumentStateTable.commit(db, card.contentId, current.revision, state);
      db.prepare("UPDATE content_documents SET state_established=1 WHERE content_id=?").run(
        card.contentId
      );
      db.prepare(
        "INSERT INTO content_document_history_receipts(content_id,state_hash) VALUES(?,?) ON CONFLICT(content_id) DO UPDATE SET state_hash=excluded.state_hash"
      ).run(card.contentId, state.hash);
    })();
    db.prepare(
      "INSERT INTO content_history_versions(id,document_id,version_key,sequence,checkpoint,metadata,state) VALUES(?,?,?,-1,1,?,?)"
    ).run(
      canonicalJson([source.documentId, "gc-unused"]),
      source.documentId,
      "gc-unused",
      canonicalJson({ kind: "baseline", time: 9, sealed: true }),
      Buffer.from(states[0]!, "hex")
    );
    return { contentId: card.contentId, documentId: source.documentId, states };
  } finally {
    tree.dispose();
    doc.destroy();
  }
}

export async function verifyWorkerHistoryGc(input: {
  page: Page;
  db: Database.Database;
  desktop: ReplicaStore;
  provider: ReplicaObjectProvider;
  directory: string;
  schemaRevision: number;
  seed: Awaited<ReturnType<typeof seedWorkerHistoryGc>>;
  coldReopen(): Promise<void>;
}) {
  let controlFailure: unknown;
  const { page, db, desktop, provider, directory, schemaRevision, seed } = input,
    privateRoots = {
      read: () => ({ complete: true, roots: [] }),
      facts: () => ({ complete: true, identities: [] }),
    },
    endpoint = new ReplicaHistoryGcEndpoint(async operation => {
      const proof = {
        local: privateRoots,
        valid: async () => true,
        close: async () => {},
        async transition(request: {
          action: "remember" | "hold" | "release";
          plan: Uint8Array;
          roots: string;
        }) {
          const local = { complete: true, versions: [] },
            inspection = inspectReplicaHistoryGc(desktop, request.plan, schemaRevision, local);
          return transitionReplicaHistoryGc(
            desktop,
            { ...request, verified: { roots: request.roots, payloads: inspection.payloadsDigest } },
            schemaRevision,
            local
          );
        },
      };
      return operation(desktop, proof);
    }, schemaRevision),
    channel = new ReplicaFactGcChannel(
      provider,
      replicaHistoryGcPorts(
        endpoint,
        {
          scope: {
            source: desktop.configuration.source,
            epoch: desktop.configuration.epoch,
            profile: desktop.profile.hash,
            checkpoint: desktop.publicationCheckpointSource().header.id,
            protocolEpoch: desktop.protocolEpoch!,
            schemaRevision,
          },
          actor: desktop.configuration.actor,
          local: () => replicaLocalFactGcPlans(desktop.driver.db, desktop.configuration),
        },
        true
      ),
      0
    ),
    sync = new AutomaticReplicaSync(
      desktop,
      provider,
      schemaRevision,
      60000,
      undefined,
      undefined,
      undefined,
      undefined,
      async context => {
        try {
          await channel.run(context);
        } catch (error) {
          controlFailure = error;
          throw error;
        }
      }
    );
  await page.clock.install();
  let round = 0;
  const cycle = async () => {
    await page.clock.setFixedTime(new Date(Date.now() + ++round * 16000));
    const result = await page.evaluate(() => window.resourceBrowser.flush());
    appendFileSync(
      join(directory, "history-gc-rounds.jsonl"),
      JSON.stringify({ round, result }) + "\n"
    );
    if (result.error) throw new Error(result.error);
    await sync.flush();
    if (controlFailure) throw controlFailure;
  };
  try {
    desktop.write(connection => {
      for (const key of ["gc-v0", "gc-v1", "gc-v2", "gc-unused"])
        connection
          .prepare("INSERT INTO content_history_retirements VALUES(?,?,?)")
          .run(canonicalJson([seed.documentId, key]), seed.documentId, key);
    });
    await sync.start();
    await cycle();
    await cycle();
    writeFileSync(
      join(directory, "history-gc-readiness.json"),
      canonicalJson({
        observation: await endpoint.observe(),
        proposal: await endpoint.propose(),
        peers: await sync.maintain(context => context.peers()),
      })
    );
    const dry = await sync.maintain(context => channel.begin(context, "dry-run"));
    for (
      let n = 0;
      n < 6 && channel.status.find(item => item.id === dry.id)?.phase !== "dry-run";
      n++
    )
      await cycle();
    expect(channel.status.find(item => item.id === dry.id)?.phase).toBe("dry-run");
    expect(
      db.prepare("SELECT version_key FROM content_history_versions WHERE state IS NULL").all()
    ).toEqual([]);
    const execution = await sync.maintain(context => channel.execute(context, dry.id));
    for (
      let n = 0;
      n < 10 && channel.status.find(item => item.id === execution.id)?.phase !== "done";
      n++
    )
      await cycle();
    expect(channel.status.find(item => item.id === execution.id)?.phase).toBe("done");
    await cycle();
    for (const connection of [db, desktop.driver.db]) {
      expect(
        connection
          .prepare(
            "SELECT version_key FROM content_history_versions WHERE state IS NULL ORDER BY version_key"
          )
          .pluck()
          .all()
      ).toEqual(["gc-unused", "gc-v0", "gc-v1"]);
      expect(
        connection
          .prepare(
            "SELECT 1 FROM replica_resource_gc_fences f LEFT JOIN replica_resource_gc_releases r USING(plan_hash) WHERE r.phase IS NULL OR r.phase<>'released'"
          )
          .get()
      ).toBeUndefined();
    }
    await db.backup(join(directory, "history-gc-collected-native.db"));
    await desktop.driver.db.backup(join(directory, "history-gc-collected-desktop.db"));
    const beforeTamper = desktop.driver.db.serialize();
    expect(() =>
      desktop.write(connection =>
        connection
          .prepare(
            "UPDATE content_history_versions SET metadata=json_set(metadata,'$.time',404) WHERE version_key='gc-v0'"
          )
          .run()
      )
    ).toThrow("REPLICA_HISTORY_GC_INVALID");
    expect(desktop.driver.db.serialize()).toEqual(beforeTamper);
    const text = "历史整理后真实原生新增输入";
    const created = await page.evaluate(
      text => window.resourceBrowser.createClosedCard(text),
      text
    );
    await page.evaluate(() => window.resourceBrowser.prepareClosedContents());
    await cycle();
    await cycle();
    expect(
      desktop.driver.db
        .prepare("SELECT 1 FROM content_snapshots WHERE content LIKE ?")
        .get(`%${text}%`)
    ).toBeDefined();
    await input.coldReopen();
    await cycle();
    const after = await page.evaluate(() => window.resourceBrowser.diagnostics());
    expect(after.publishedObjects).toBe(0);
    await db.backup(join(directory, "history-gc-final-native.db"));
    await desktop.driver.db.backup(join(directory, "history-gc-final-desktop.db"));
    return {
      passed: true,
      dry: dry.id,
      execution: execution.id,
      seed,
      created,
      text,
      coldPuts: after.publishedObjects,
      rounds: round,
    };
  } finally {
    await sync.stop();
  }
}

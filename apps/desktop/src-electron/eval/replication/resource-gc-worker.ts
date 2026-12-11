import { expect } from "vitest";
import type Database from "better-sqlite3";
import type { Page } from "@playwright/test";
import { join } from "node:path";
import { appendFileSync, writeFileSync } from "node:fs";
import { rootPayload, STORAGE_PROTOCOL } from "@tau/db-schema/sync-protocol";
import { canonicalJson, type TablePolicy } from "@tau/db-schema/replication";
import { mainReplicaStorageTypes } from "@tau/db-schema/main-replication";
import { mainReplicaRootContributor } from "@tau/database-replication/main/retention-roots";
import type { ReplicaStore } from "@tau/database-replication/store";
import { ReplicaResourceGcChannel } from "@tau/database-replication/resource-gc-channel";
import {
  inspectReplicaResourceGc,
  inspectReplicaResourceGcCandidates,
  inspectReplicaResourceGcProbe,
  transitionReplicaResourceGc,
} from "@tau/database-replication/resource-gc-participant";
import { loadReplicaResourceLifecycle } from "@tau/database-replication/resource-gc-lifecycle";
import { replicaLocalResourceGcPlans } from "@tau/database-replication/resource-gc-fence";
import {
  AutomaticReplicaSync,
  bytesHash,
  libraryObjectRoot,
  type ReplicaObjectProvider,
} from "@tau/database-replication/transport";
import { ReplicaResourceFiles } from "../../main/modules/database-replication/resource-files";

export async function verifyWorkerResourceGc(input: {
  page: Page;
  db: Database.Database;
  desktop: ReplicaStore;
  policies: Readonly<Record<string, TablePolicy>>;
  provider: ReplicaObjectProvider;
  directory: string;
  schemaRevision: number;
  importResource(path: string): Promise<string>;
}) {
  const { page, db, desktop, directory, schemaRevision } = input;
  const material = [Uint8Array.of(0, 255, 128, 1), Uint8Array.of(2, 128, 255, 0)].map(bytes => {
    const value = {
      format: STORAGE_PROTOCOL.format,
      version: STORAGE_PROTOCOL.version,
      name: "resource",
      size: bytes.length,
      chunks: [{ size: bytes.length, sha256: bytesHash(bytes) }],
      rootHash: "",
    };
    value.rootHash = bytesHash(rootPayload(value));
    return {
      value,
      bytes,
      name: `${libraryObjectRoot(desktop.configuration.source, desktop.configuration.epoch)}resources/chunks/${bytesHash(bytes)}.bin`,
    };
  });
  page.on("console", message => {
    if (message.text().startsWith("[replica:resource]"))
      appendFileSync(join(directory, "gc-browser.log"), message.text() + "\n");
  });
  await page.clock.install();
  let round = 0,
    lateCard: { contentId: number } | undefined,
    sweepCalls = 0;
  const text = "回收完成前的真实快速收集，原输入必须封口并跨端接纳";
  const provider: ReplicaObjectProvider = {
    get: input.provider.get.bind(input.provider),
    putImmutable: input.provider.putImmutable.bind(input.provider),
    list: input.provider.list.bind(input.provider),
    deleteObjects: async names => {
      if (!input.provider.deleteObjects) throw new Error("fixture deletion unavailable");
      sweepCalls++;
      const result = await input.provider.deleteObjects(names);
      // 设备已确认隔离，此时新输入必须留在来源队列，不依赖已删的无关附件。
      lateCard = await page.evaluate(text => window.resourceBrowser.createClosedCard(text), text);
      expect(
        db
          .prepare(
            "SELECT 1 FROM replica_resource_gc_fences f LEFT JOIN replica_resource_gc_releases r USING(plan_hash) WHERE r.phase IS NULL"
          )
          .get()
      ).toBeDefined();
      await db.backup(join(directory, "gc-pending-native.db"));
      await desktop.driver.db.backup(join(directory, "gc-before-done-desktop.db"));
      return result;
    },
  };
  const files = new ReplicaResourceFiles(desktop, join(directory, "gc-desktop-files"), provider);
  const local = mainReplicaRootContributor(mainReplicaStorageTypes(input.policies), {
    resources: () => files.retentionPins(),
    content: { read: () => ({ complete: true, roots: [] }) },
  });
  const scope = {
    source: desktop.configuration.source,
    epoch: desktop.configuration.epoch,
    profile: desktop.profile.hash,
    checkpoint: desktop.publicationCheckpointSource().header.id,
    protocolEpoch: desktop.protocolEpoch!,
    schemaRevision,
  };
  const collection = new ReplicaResourceGcChannel(
    provider,
    {
      scope,
      actor: desktop.configuration.actor,
      local: () => replicaLocalResourceGcPlans(desktop.driver.db, desktop.configuration),
      probe: async bytes => inspectReplicaResourceGcProbe(desktop, bytes, schemaRevision, local),
      candidates: async (names, lifecycle) =>
        inspectReplicaResourceGcCandidates(desktop, names, lifecycle, schemaRevision, local),
      participate: async request => {
        const inspection = inspectReplicaResourceGc(desktop, request.plan, schemaRevision, local);
        return {
          inspection,
          transition:
            request.action === "inspect"
              ? { applied: false }
              : transitionReplicaResourceGc(desktop, request, schemaRevision, local),
          valid: true,
        };
      },
      quarantineBytes: (mark, check) => files.quarantineBytes(mark, check),
      prepareRelease: (inspection, check) => files.prepareGcRelease(inspection, check),
    },
    0
  );
  const sync = new AutomaticReplicaSync(
    desktop,
    provider,
    schemaRevision,
    60000,
    undefined,
    undefined,
    undefined,
    undefined,
    context => collection.run(context)
  );
  const cycle = async () => {
    await page.clock.setFixedTime(new Date(Date.now() + ++round * 16000));
    const status = await page.evaluate(() => window.resourceBrowser.flush());
    appendFileSync(join(directory, "gc-rounds.jsonl"), JSON.stringify({ round, status }) + "\n");
    if (status.error) throw new Error(status.error);
    await sync.flush();
  };
  try {
    await page.evaluate(() => window.resourceBrowser.setMode("missing"));
    for (const { value, bytes, name } of material) {
      writeFileSync(join(directory, `${value.rootHash}.bin`), bytes);
      await provider.putImmutable(name, bytes);
    }
    desktop.write(connection => {
      for (const { value } of material)
        connection
          .prepare("INSERT INTO resource_blobs VALUES(?,?)")
          .run(value.rootHash, canonicalJson(value));
    });
    await sync.start();
    await cycle();
    await cycle();
    const lifecycle = await loadReplicaResourceLifecycle(
      provider,
      desktop.configuration,
      () => undefined
    );
    const readiness = await sync.maintain(async context => ({
      roots: desktop.retentionRoots("resource_blobs", local),
      inventory: inspectReplicaResourceGcCandidates(
        desktop,
        material.map(item => item.name),
        lifecycle,
        schemaRevision,
        local
      ),
      peers: await context.peers(),
    }));
    writeFileSync(join(directory, "gc-readiness.json"), canonicalJson(readiness));
    const dry = await sync.maintain(context =>
      collection.begin(
        context,
        "dry-run",
        material.map(item => item.name)
      )
    );
    for (
      let n = 0;
      n < 5 && collection.status.find(plan => plan.id === dry.id)?.phase !== "dry-run";
      n++
    )
      await cycle();
    expect(collection.status.find(plan => plan.id === dry.id)?.phase).toBe("dry-run");
    expect(sweepCalls).toBe(0);
    await page.evaluate(() => window.resourceBrowser.setMode("normal"));
    const execution = await sync.maintain(context => collection.execute(context, dry.id));
    for (let n = 0; n < 8 && !lateCard; n++) await cycle();
    expect(lateCard).toBeDefined();
    expect(sweepCalls).toBe(1);
    expect(
      db.prepare("SELECT count(*) FROM replica_capture_batches").pluck().get()
    ).toBeGreaterThan(0);
    await cycle();
    expect(
      db.prepare("SELECT count(*) FROM replica_publication_pending").pluck().get()
    ).toBeGreaterThan(0);
    expect(
      desktop.driver.db
        .prepare("SELECT 1 FROM content_snapshots WHERE content LIKE ?")
        .get(`%${text}%`)
    ).toBeUndefined();
    await db.backup(join(directory, "gc-unsealed-native.db"));
    const prepared = await page.evaluate(() => window.resourceBrowser.prepareClosedContents());
    expect(prepared).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ contentId: lateCard!.contentId, pending: false }),
      ])
    );
    await page.evaluate(() => window.resourceBrowser.setMode("normal"));
    for (let n = 0; n < 5; n++) await cycle();
    expect(collection.status.find(plan => plan.id === execution.id)?.phase).toBe("done");
    expect(db.prepare("SELECT count(*) FROM replica_publication_pending").pluck().get()).toBe(0);
    expect(
      db
        .prepare(
          "SELECT 1 FROM replica_resource_gc_fences f LEFT JOIN replica_resource_gc_releases r USING(plan_hash) WHERE r.phase IS NULL"
        )
        .get()
    ).toBeUndefined();
    expect(
      desktop.driver.db
        .prepare("SELECT 1 FROM content_snapshots WHERE content LIKE ?")
        .get(`%${text}%`)
    ).toBeDefined();
    for (const item of material) expect(await provider.get(item.name)).toBeUndefined();
    const reference = await input.importResource(
      join(directory, `${material[0]!.value.rootHash}.bin`)
    );
    const editPrefix = "回收后继续真实编辑：";
    const edit = await page.evaluate(
      input => window.resourceBrowser.editContent(input.id, input.text, input.reference),
      { id: lateCard!.contentId, text: editPrefix, reference }
    );
    for (let n = 0; n < 3; n++) await cycle();
    expect(
      db.prepare("SELECT count(*) FROM content_history_versions").pluck().get()
    ).toBeGreaterThan(0);
    await page.evaluate(() => window.resourceBrowser.pause());
    const before = await page.evaluate(() => window.resourceBrowser.diagnostics());
    await cycle();
    const after = await page.evaluate(() => window.resourceBrowser.diagnostics());
    expect(after.publishedObjects).toBe(before.publishedObjects);
    await db.backup(join(directory, "gc-final-native.db"));
    await desktop.driver.db.backup(join(directory, "gc-final-desktop.db"));
    return {
      passed: true,
      sweepCalls,
      dryRun: dry.id,
      execution: execution.id,
      lateCard,
      edit,
      text: editPrefix + text,
      initialText: text,
      material: material.map(({ value, name }) => ({ id: value.rootHash, name, manifest: value })),
      coldPuts: after.publishedObjects - before.publishedObjects,
    };
  } finally {
    await sync.stop();
  }
}

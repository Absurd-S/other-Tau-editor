// @vitest-environment node
import { nativeLogicalRows } from "./table-reference-fixture";
import { expect, it, vi } from "vitest";
vi.mock("electron");
import Database from "better-sqlite3";
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { build, createServer } from "vite";
import { chromium, type Page } from "@playwright/test";
import { collectNodeDocumentResources, readNodeDocument } from "@tau/collaboration";
import * as Y from "yjs";
import schema from "@tau/db-schema/schema/main.sql?raw";
import replicaSchema from "@tau/db-schema/schema/main-replica.sql?raw";
import SCHEMA_REVISION from "@tau/db-schema/schema/main-version.json";
import { auditMainReplicationCatalog } from "@tau/db-schema/main-replication";
import { mainReplicaCaptureTables } from "@tau/database-replication/main/storage";
import { RecoveryRowStore } from "@tau/database-replication/recovery-rows";
import { prepareContentContract } from "@tau/db-schema/content-contracts";
import declarations from "@tau/db-schema/schema/main/40_resource.replication";
import {
  compileReplicationProfile,
  replicaMetadataPolicies,
  type TablePolicy,
} from "@tau/db-schema/replication";
import { CHUNK_BYTES, type ChunkManifest } from "@tau/db-schema/sync-protocol";
import { ReplicaStore } from "@tau/database-replication/store";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { AutomaticReplicaSync } from "@tau/database-replication/transport";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { desktopReplicaCodecs } from "../../main/modules/database-replication/codecs";
import { desktopMainReplicaStoreOptions } from "../../main/modules/database-replication/main-storage";
import { ensureMainSchema } from "../../main/modules/main-schema";
import CardTable from "../../main/modules/tables/card";
import { LibraryHistory } from "../../main/modules/content-runtime/library-history";
import { ReplicaResourceFiles } from "../../main/modules/database-replication/resource-files";
import {
  LoopbackReplicaProvider,
  startLocalReplicaRelay,
} from "../../main/modules/database-replication/local-relay";
import { nativeResourceDirectory, nativeResourcePort } from "./native-resource-port";
import { mountStorage, restrictWorker } from "./native-storage-validation";
import type {} from "../../../../mobile/validation/replication/resources-entry";
import { verifyWorkerResourceGc } from "./resource-gc-worker";
import { seedWorkerHistoryGc, verifyWorkerHistoryGc } from "./history-gc-worker";

const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
it.runIf(process.env.TAU_MOBILE_RESOURCE_BROWSER === "1")(
  process.env.TAU_HISTORY_GC_WORKER === "1"
    ? "实际移动Worker原生历史回收保全不可变资源清单，释放后新增及重开零重传"
    : "实际移动自动宿主分页传输真实附件，坏片缺片及提交后退出重开仍逐字节收敛",
  async () => {
    const resourceGc = process.env.TAU_RESOURCE_GC_WORKER === "1";
    const historyGc = process.env.TAU_HISTORY_GC_WORKER === "1";
    const resourceDownloadMode = resourceGc || historyGc ? undefined : ("idle-prefetch" as const);
    const fullLibrary = resourceGc || historyGc || process.env.TAU_MOBILE_FULL_LIBRARY === "1";
    const schemaRevision = fullLibrary ? SCHEMA_REVISION : 1;
    const originals =
      resourceGc || historyGc
        ? []
        : (
            JSON.parse(
              readFileSync(
                resolve(
                  process.env.TAU_REPLICA_RESOURCE_ORIGINALS ??
                    "../../output/replica-business/capture-resources-latest.json"
                ),
                "utf8"
              )
            ) as { originals: { file: string; hash: string }[] }
          ).originals;
    if (!resourceGc && !historyGc && originals.length !== 4)
      throw new Error("four actual read-only resources required");
    for (const original of originals) expect(hash(readFileSync(original.file))).toBe(original.hash);
    const directory = resolve(
      "../../output/replica-business/mobile-resource-browser",
      randomUUID()
    );
    mkdirSync(join(directory, "inputs"), { recursive: true });
    const file = join(directory, "main.db"),
      db = new Database(file);
    db.exec(schema);
    if (fullLibrary) ensureMainSchema(db);
    db.pragma("foreign_keys=ON");
    db.exec(
      "INSERT INTO library_identity VALUES(1,'library','base',NULL,1);INSERT INTO schema_meta VALUES('local_generation','generation',1)"
    );
    const baselineBodies: string[] = [];
    if (fullLibrary && !resourceGc && !historyGc) {
      const paragraph = await prepareContentContract("tau.paragraph", {
        type: "paragraph",
        dataVersion: 1,
        kind: "block",
      });
      const image = await prepareContentContract("tau.image", {
        type: "image",
        dataVersion: 1,
        kind: "block",
        isVoid: true,
        resources: [{ path: "url", kind: "image", preview: "previewUrl" }],
      });
      for (let index = 0; index < 2; index++) {
        const text = `首次启用前正文-${index}`;
        baselineBodies.push(text);
        const content = [
          {
            type: "paragraph" as const,
            tauContract: paragraph.id,
            children: [{ type: "formatted" as const, text }],
          },
          {
            type: "image" as const,
            tauContract: image.id,
            url: index
              ? "tau-collab-local:21e151dd-0916-4a31-bd7b-2d1b36da6e0f"
              : "~/.editor/resources/legacy-missing.png",
            children: [{ type: "formatted" as const, text: "" }],
          },
        ];
        CardTable.createCard(db, {
          tags: [],
          isTop: false,
          count: 4,
          content,
          contracts: { [paragraph.id]: paragraph.contract, [image.id]: image.contract },
        });
      }
    }
    const historySeed = historyGc ? await seedWorkerHistoryGc(db) : undefined;
    const catalog = readReplicationCatalog(db);
    const audit = fullLibrary ? auditMainReplicationCatalog(catalog) : undefined;
    if (audit) expect(audit.issues.filter(issue => issue.code !== "pending")).toEqual([]);
    const policies: Record<string, TablePolicy> =
      audit?.policies ??
      Object.fromEntries(
        catalog.map(table => [
          table.name,
          table.name === "resource_blobs" ? declarations.resource_blobs.policy : { scope: "local" },
        ])
      );
    const storeOptions = fullLibrary ? desktopMainReplicaStoreOptions(policies) : {};
    const profile = await compileReplicationProfile(
      catalog,
      { ...policies, ...replicaMetadataPolicies },
      async bytes => hash(bytes)
    );
    const configuration = {
      sourceId: "library",
      generation: "generation",
      epoch: "mobile-resource-browser",
      actor: "mobile-resources",
      profileHash: profile.hash,
      tables: fullLibrary
        ? [...mainReplicaCaptureTables(policies)]
        : ["resource_blobs", "resource_local_files"],
    };
    const resourceDirectory = nativeResourceDirectory(directory, configuration.sourceId);
    const scope = { database: "library", configuration };
    const resourceScope = {
      expectedDatabaseName: "library",
      expectedGeneration: "generation",
      expectedSourceId: "library",
    };
    const openNative = () =>
      nativeResourcePort(directory, join(directory, "native.log"), {
        test: "database::capture::tests::native_capture_ports",
        environment: { TAU_NATIVE_CAPTURE_DB: file },
        marker: "TAU_NATIVE_CAPTURE_REPLY:",
      });
    let port = openNative();
    const relay = await startLocalReplicaRelay({ database: join(directory, "relay.db") });
    const provider = new LoopbackReplicaProvider(relay.url, relay.token);
    let desktop: ReplicaStore | undefined,
      full: ReplicaStore | undefined,
      sync: AutomaticReplicaSync | undefined;
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    const site = join(directory, "site");
    await build({
      configFile: false,
      define: { __TAU_MOBILE_AI_ENABLED__: "true" },
      root: resolve("../mobile"),
      logLevel: "error",
      build: {
        outDir: site,
        rolldownOptions: { input: resolve("../mobile/validation/replication/resources.html") },
      },
    });
    const server = await createServer({
      configFile: false,
      root: site,
      logLevel: "error",
      plugins: [
        {
          name: "native-resource-bridge",
          configureServer(current) {
            mountStorage(current, () => port);
            current.middlewares.use((request, response, next) => {
              if (request.url !== "/replica-native") {
                next();
                return;
              }
              void (async () => {
                try {
                  let body = "";
                  for await (const chunk of request) body += String(chunk);
                  const result = await port.request(JSON.parse(body));
                  response.setHeader("content-type", "application/json");
                  response.end(JSON.stringify({ result }));
                } catch (error) {
                  response.statusCode = 500;
                  response.end(
                    JSON.stringify({
                      error: error instanceof Error ? error.message : String(error),
                    })
                  );
                }
              })();
            });
          },
        },
      ],
      server: {
        hmr: false,
        watch: null,
        host: "127.0.0.1",
        port: 0,
        proxy: { "/objects": relay.url, "/changes": relay.url },
      },
    });
    const records: {
      reference: string;
      hash: string;
      bytes: number;
      origin: "mobile" | "desktop";
    }[] = [];
    const edits: {
      contentId: number;
      documentId: string;
      operationId: string;
      stateHash: string;
      text: string;
      reference: string;
      expectedText: string;
    }[] = [];
    const expectedBodies = new Map<number, string>();
    let captureFaults = 0,
      crashes = 0,
      duplicateImports = 0;
    let browserPage: Page | undefined;
    const errors: string[] = [];
    const startBrowser = async () => {
      if (browserPage) return browserPage;
      await server.listen();
      const address = server.httpServer?.address();
      if (!address || typeof address === "string")
        throw new Error("resource browser server absent");
      browser = await chromium.launch({
        headless: true,
        channel: process.env.TAU_BROWSER_CHANNEL ?? "msedge",
      });
      browserPage = await browser.newPage();
      await restrictWorker(browserPage, site);
      browserPage.on("pageerror", error => errors.push(error.message));
      await browserPage.goto(
        `http://127.0.0.1:${address.port}/validation/replication/resources.html`
      );
      await browserPage.waitForFunction(
        () => Boolean(window.resourceBrowser),
        {},
        { timeout: 30000 }
      );
      return browserPage;
    };
    try {
      if (fullLibrary && !resourceGc && !historyGc) {
        const unprepared = new ReplicaDriver({}, file);
        try {
          await expect(
            ReplicaStore.open(
              unprepared,
              { source: "library", epoch: configuration.epoch, actor: configuration.actor },
              policies,
              undefined,
              undefined,
              desktopReplicaCodecs,
              storeOptions
            )
          ).rejects.toThrow("REPLICA_BASELINE_NOT_READY");
          expect(unprepared.db.prepare("SELECT 1 FROM replica_state").get()).toBeUndefined();
          expect(
            unprepared.db.prepare("SELECT 1 FROM content_document_states").get()
          ).toBeUndefined();
          const original = unprepared.db
            .prepare("SELECT content FROM content_snapshots ORDER BY id")
            .pluck()
            .all()
            .join("\n");
          for (const text of baselineBodies) expect(original).toContain(text);
        } finally {
          unprepared.close();
        }
        db.exec(
          "ALTER TABLE home_panel_layout ADD COLUMN legacy_payload BLOB;INSERT INTO home_panel_layout(panel_id,sort,hidden,update_time,legacy_payload)VALUES('legacy-schema',9007199254740993,0,1,x'00FF80');"
        );
        const page = await startBrowser();
        const saved = await page.evaluate(input => window.resourceBrowser.enroll(input), {
          scope,
          options: { policies },
        });
        expect(saved.profileHash).toBe(profile.hash);
        expect(
          db
            .prepare(
              "SELECT 1 FROM pragma_table_info('home_panel_layout') WHERE name='legacy_payload'"
            )
            .get()
        ).toBeUndefined();
        const schemaOriginals = db
          .prepare(
            "SELECT id FROM recovery_records WHERE table_name='home_panel_layout' AND reason_code='legacy-schema-columns'"
          )
          .pluck()
          .all() as string[];
        const schemaArchive = new RecoveryRowStore(db, "library", new Set(["home_panel_layout"]));
        expect(
          schemaOriginals
            .map(id => schemaArchive.read(id))
            .some(row => {
              const cell = row.values.at(-1);
              return (
                cell?.type === "blob" && Buffer.from(cell.bytes).equals(Buffer.from([0, 255, 128]))
              );
            })
        ).toBe(true);
        expect(
          db
            .prepare("SELECT sort FROM home_panel_layout WHERE panel_id='legacy-schema'")
            .safeIntegers(true)
            .pluck()
            .get()
        ).toBe(9007199254740993n);
        const missing = db
          .prepare(
            "SELECT id,manifest FROM resource_blobs WHERE json_extract(manifest,'$.format')='tau-resource-unavailable' ORDER BY id"
          )
          .all() as { id: string; manifest: string }[];
        expect(missing.map(row => JSON.parse(row.manifest).reason).sort()).toEqual([
          "legacy-original-missing",
          "legacy-source-unresolved",
        ]);
        for (const row of missing)
          expect(
            db.prepare("SELECT 1 FROM resource_local_files WHERE blob_id=?").get(row.id)
          ).toBeUndefined();
        const originals = db
          .prepare(
            "SELECT id FROM recovery_records WHERE reason_code='legacy-resource-original-missing' AND table_name IN('contents','content_document_blocks')"
          )
          .pluck()
          .all() as string[];
        const preserved = originals.map(id =>
          new RecoveryRowStore(
            db,
            "library",
            new Set(["contents", "content_document_blocks"])
          ).read(id)
        );
        for (const reference of [
          "~/.editor/resources/legacy-missing.png",
          "tau-collab-local:21e151dd-0916-4a31-bd7b-2d1b36da6e0f",
        ])
          expect(
            preserved.some(row =>
              row.values.some(
                value =>
                  value.type === "text" && Buffer.from(value.bytes).includes(Buffer.from(reference))
              )
            )
          ).toBe(true);
        configuration.actor = saved.actor;
        configuration.epoch = saved.epoch;
      }
      if (resourceGc || historyGc) {
        const page = await startBrowser();
        if (historyGc) {
          let ready = false;
          for (let round = 0; round < 8 && !ready; round++) {
            const prepared = await page.evaluate(
              scope => window.resourceBrowser.prepareClosedContents(scope),
              scope
            );
            expect(prepared.some(item => item.status === "failed")).toBe(false);
            ready = prepared.every(
              item => !(("pending" in item && item.pending) || item.status === "pending")
            );
          }
          expect(ready).toBe(true);
        }
        const saved = await page.evaluate(input => window.resourceBrowser.enroll(input), {
          scope,
          options: { policies },
        });
        configuration.actor = saved.actor;
        configuration.epoch = saved.epoch;
      }
      await port.request({ action: "configure", configuration });
      const baseline = await ReplicaStore.open(
        new ReplicaDriver({}, file),
        { source: "library", epoch: configuration.epoch, actor: configuration.actor },
        policies,
        undefined,
        undefined,
        desktopReplicaCodecs,
        storeOptions
      );
      const checkpoint = baseline.checkpoint();
      baseline.close();
      const create = async (actor: string) => {
        const driver = new ReplicaDriver({}, join(directory, `${actor}.db`));
        driver.db.exec(fullLibrary ? replicaSchema : schema);
        return ReplicaStore.open(
          driver,
          { source: "library", epoch: configuration.epoch, actor },
          policies,
          checkpoint,
          undefined,
          desktopReplicaCodecs,
          { ...storeOptions, eventWindow: actor === "full" ? false : undefined }
        );
      };
      desktop = await create("desktop");
      full = await create("full");
      full.reconcile();
      const sourceFiles = new ReplicaResourceFiles(
        desktop,
        join(directory, "desktop-files"),
        provider
      );
      sync = new AutomaticReplicaSync(desktop, provider, schemaRevision, 60000, (check, context) =>
        sourceFiles.sync(check, undefined, context)
      );
      if (resourceDownloadMode) sync.configure({ ...sync.configuration, resourceDownloadMode });
      await sync.start();
      const page = await startBrowser();
      await page.evaluate(input => window.resourceBrowser.open(input), {
        scope,
        options: { policies, maxBatches: 16 },
        relayToken: relay.token,
        schemaRevision,
        ordinaryRegistration: fullLibrary,
        resourceDownloadMode,
      });
      if (historySeed) {
        await sync.stop();
        const report = await verifyWorkerHistoryGc({
          page,
          db,
          desktop,
          provider,
          directory,
          schemaRevision,
          seed: historySeed,
          coldReopen: async () => {
            await page.evaluate(() => window.resourceBrowser.close());
            await port.request({ action: "reopen" });
            await page.reload();
            await page.waitForFunction(() => Boolean(window.resourceBrowser));
            await page.evaluate(input => window.resourceBrowser.open(input), {
              scope,
              options: { policies, maxBatches: 16 },
              relayToken: relay.token,
              schemaRevision,
              ordinaryRegistration: true,
            });
          },
        });
        writeFileSync(join(directory, "history-gc.json"), JSON.stringify(report, null, 2));
        console.info("[history-gc-worker]", directory);
        return;
      }
      if (resourceGc) {
        await sync.stop();
        const report = await verifyWorkerResourceGc({
          page,
          db,
          desktop,
          policies,
          provider,
          directory,
          schemaRevision,
          importResource: path =>
            port.request<string>({ action: "importResource", scope: resourceScope, path }),
        });
        writeFileSync(join(directory, "resource-gc.json"), JSON.stringify(report, null, 2));
        console.info("[resource-gc-worker]", directory);
        return;
      }
      for (const connection of [db, desktop.driver.db, full.driver.db]) {
        const bodies = (
          connection
            .prepare("SELECT s.content FROM content_snapshots s JOIN cards c ON c.content_id=s.id")
            .all() as { content: string | null }[]
        )
          .map(row => row.content ?? "")
          .join("\n");
        for (const text of baselineBodies)
          expect(
            bodies,
            "initial card body must survive enrollment and baseline reception"
          ).toContain(text);
      }
      if (fullLibrary) {
        const text = "启用后未打开的移动快速收集正文";
        await page.evaluate(() => window.resourceBrowser.pause());
        const before = db.prepare("SELECT count(*) FROM cards").pluck().get();
        await port.request({ action: "fail" });
        await expect(
          page.evaluate(text => window.resourceBrowser.createClosedCard(text), text)
        ).rejects.toThrow("native capture fault");
        await port.request({ action: "resume" });
        expect(db.prepare("SELECT count(*) FROM cards").pluck().get()).toBe(before);
        const card = await page.evaluate(
          text => window.resourceBrowser.createClosedCard(text),
          text
        );
        baselineBodies.push(text);
        expect(
          db.prepare("SELECT 1 FROM content_document_states WHERE content_id=?").get(card.contentId)
        ).toBeUndefined();
        expect(
          db
            .prepare("SELECT 1 FROM content_document_intents WHERE content_id=?")
            .get(card.contentId)
        ).toBeUndefined();
        const waiting = await page.evaluate(() => window.resourceBrowser.flush());
        expect(waiting.status?.phase).toBe("waiting");
        await sync.flush();
        expect(desktop.driver.db.prepare("SELECT count(*) FROM cards").pluck().get()).toBe(
          BigInt(baselineBodies.length - 1)
        );
        await page.evaluate(() => window.resourceBrowser.pause());
        const prepared = await page.evaluate(() => window.resourceBrowser.prepareClosedContents());
        expect(prepared).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              contentId: card.contentId,
              status: "prepared",
              pending: false,
            }),
          ])
        );
        await page.evaluate(() => window.resourceBrowser.flush());
        await sync.flush();
        expect(desktop.driver.db.prepare("SELECT count(*) FROM cards").pluck().get()).toBe(
          BigInt(baselineBodies.length)
        );
      }
      await page.evaluate(() => window.resourceBrowser.pause());
      for (let round = 0; round < 24; round++) {
        const input = join(directory, "inputs", "same-path.bin");
        if (round < 4) {
          const original = originals[round];
          if (!original) throw new Error("original absent");
          copyFileSync(original.file, input);
        } else
          writeFileSync(
            input,
            Buffer.concat([
              Buffer.alloc(CHUNK_BYTES, 37),
              Buffer.from(`mobile-resource-browser-${round}-中文`),
            ])
          );
        const bytes = readFileSync(input),
          origin = round % 2 === 0 ? "mobile" : "desktop";
        let reference: string;
        if (origin === "mobile") {
          if (round % 6 === 0) {
            const count = db.prepare("SELECT count(*) FROM resource_blobs").pluck().get();
            await port.request({ action: "fail" });
            await expect(
              port.request({ action: "importResource", path: input, scope: resourceScope })
            ).rejects.toThrow("native capture fault");
            expect(db.prepare("SELECT count(*) FROM resource_blobs").pluck().get()).toBe(count);
            await port.request({ action: "resume" });
            captureFaults++;
          }
          reference = await port.request<string>({
            action: "importResource",
            path: input,
            scope: resourceScope,
          });
          if (round % 4 === 0) {
            await port.request({ action: "importResource", path: input, scope: resourceScope });
            duplicateImports++;
          }
        } else reference = await sourceFiles.importFile(input);
        records.push({ reference, hash: hash(bytes), bytes: bytes.length, origin });
        if (fullLibrary && round % 4 === 0) {
          const index = (round / 4) % baselineBodies.length;
          const contentId = Number(
            db
              .prepare("SELECT content_id FROM cards ORDER BY id LIMIT 1 OFFSET ?")
              .pluck()
              .get(index)
          );
          const text = `实际移动编辑-${round} `;
          const edit = await page.evaluate(
            ({ contentId, text, reference }) =>
              window.resourceBrowser.editContent(contentId, text, reference),
            { contentId, text, reference }
          );
          const expectedText = text + (expectedBodies.get(contentId) ?? baselineBodies[index]);
          expectedBodies.set(contentId, expectedText);
          edits.push({ ...edit, expectedText });
        }
      }
      await sync.flush();
      await page.evaluate(() => window.resourceBrowser.setMode("missing"));
      const absent = await page.evaluate(() => window.resourceBrowser.flush());
      expect(absent.error).toContain("REPLICA_RESOURCES_INVALID:");
      expect(
        (await page.evaluate(() => window.resourceBrowser.diagnostics())).missingParts
      ).toBeGreaterThan(0);
      await page.evaluate(() => window.resourceBrowser.setMode("corrupt"));
      let damaged = false;
      for (let pass = 0; pass < 6; pass++) {
        const result = await page.evaluate(() => window.resourceBrowser.flush());
        if (result.error) {
          expect(result.error).toContain("REPLICA_RESOURCES_INVALID:");
          damaged = true;
        }
      }
      expect(damaged).toBe(true);
      const lateInput = join(directory, "inputs", "same-path.bin");
      const lateBytes = Buffer.concat([
        Buffer.alloc(CHUNK_BYTES, 37),
        Buffer.from("late resource upload acknowledgement"),
      ]);
      writeFileSync(lateInput, lateBytes);
      const lateReference = await port.request<string>({
        action: "importResource",
        path: lateInput,
        scope: resourceScope,
      });
      records.push({
        reference: lateReference,
        hash: hash(lateBytes),
        bytes: lateBytes.length,
        origin: "mobile",
      });
      await page.evaluate(() => window.resourceBrowser.setMode("lost-upload"));
      for (let pass = 0; pass < 7; pass++) {
        await page.evaluate(() => window.resourceBrowser.flush());
        await sync.flush();
      }
      await page.evaluate(() => window.resourceBrowser.setMode("normal"));
      const emptyInput = join(directory, "inputs", "empty.bin");
      writeFileSync(emptyInput, Buffer.alloc(0));
      const emptyReference = await sourceFiles.importFile(emptyInput);
      records.push({
        reference: emptyReference,
        hash: hash(Buffer.alloc(0)),
        bytes: 0,
        origin: "desktop",
      });
      await sync.flush();
      const settle = async () => {
        const progress = [];
        for (let pass = 0; pass < 8; pass++) {
          const result = await page.evaluate(() => window.resourceBrowser.flush());
          expect(result.error).toBeUndefined();
          await sync?.flush();
          const status = await page.evaluate(() => window.resourceBrowser.status());
          progress.push({ mobile: status, desktop: sync?.status });
          if (
            status?.resources?.pending === 0 &&
            sync?.status.resources?.pending === 0 &&
            status.resources.failed.length === 0 &&
            sync.status.resources.failed.length === 0
          )
            return;
        }
        throw new Error(`resource host did not settle: ${JSON.stringify(progress)}`);
      };
      await settle();
      for (const record of records) {
        const resolved = await page.evaluate(
          reference => window.resourceBrowser.resolve(reference),
          record.reference
        );
        if (!resolved) throw new Error("foreground native resource unavailable");
        expect(hash(readFileSync(resolved))).toBe(record.hash);
      }
      await settle();
      const idleBefore = await page.evaluate(() => window.resourceBrowser.diagnostics());
      for (let pageIndex = 0; pageIndex < 7; pageIndex++)
        await page.evaluate(() => window.resourceBrowser.flush());
      const idleAfter = await page.evaluate(() => window.resourceBrowser.diagnostics());
      expect(idleAfter.nativeChunkReads).toBe(idleBefore.nativeChunkReads);
      expect(idleAfter.uploadedBytes).toBe(idleBefore.uploadedBytes);
      const target = records.find(
        record => record.origin === "desktop" && record.bytes > CHUNK_BYTES
      );
      if (!target) throw new Error("multipart target absent");
      const id = target.reference.slice("tau-resource:".length);
      const manifest = JSON.parse(
        db.prepare("SELECT manifest FROM resource_blobs WHERE id=?").pluck().get(id) as string
      ) as ChunkManifest;
      const tail = manifest.chunks.at(-1);
      if (!tail) throw new Error("target tail absent");
      const forgetTarget = () => {
        rmSync(join(resourceDirectory, "blobs", `${id}.bin`), { force: true });
        rmSync(join(resourceDirectory, "chunks", `${tail.sha256}.part`), { force: true });
      };
      await page.evaluate(() => window.resourceBrowser.pause());
      forgetTarget();
      await page.evaluate(
        reference => window.resourceBrowser.armCrash("installChunk", reference),
        target.reference
      );
      await expect(
        page.evaluate(reference => window.resourceBrowser.resolve(reference), target.reference)
      ).rejects.toThrow(/native resource peer (exited 96|unavailable)/);
      await expect(port.close()).rejects.toThrow("exited 96");
      port = openNative();
      await page.evaluate(() => window.resourceBrowser.pause());
      crashes++;
      expect(readFileSync(join(resourceDirectory, "chunks", `${tail.sha256}.part`)).length).toBe(
        tail.size
      );
      await settle();
      await page.evaluate(() => window.resourceBrowser.pause());
      rmSync(join(resourceDirectory, "blobs", `${id}.bin`), { force: true });
      await port.request({
        action: "unmanaged",
        sql: `DELETE FROM resource_local_files WHERE blob_id='${id}'`,
      });
      await page.evaluate(
        reference => window.resourceBrowser.armCrash("resolve", reference),
        target.reference
      );
      await expect(
        page.evaluate(reference => window.resourceBrowser.resolve(reference), target.reference)
      ).rejects.toThrow(/native resource peer (exited 96|unavailable)/);
      await expect(port.close()).rejects.toThrow("exited 96");
      port = openNative();
      await page.evaluate(() => window.resourceBrowser.pause());
      crashes++;
      expect(hash(readFileSync(join(resourceDirectory, "blobs", `${id}.bin`)))).toBe(target.hash);
      expect(
        db.prepare("SELECT file_path FROM resource_local_files WHERE blob_id=?").pluck().get(id)
      ).toBe(join(resourceDirectory, "blobs", `${id}.bin`));
      await settle();
      await page.evaluate(() => window.resourceBrowser.pause());
      const barrierInput = join(directory, "inputs", "cancelled-upload.bin");
      const barrierBytes = Buffer.from("native upload cancellation keeps its confirmed input");
      writeFileSync(barrierInput, barrierBytes);
      const barrierReference = await port.request<string>({
        action: "importResource",
        path: barrierInput,
        scope: resourceScope,
      });
      records.push({
        reference: barrierReference,
        hash: hash(barrierBytes),
        bytes: barrierBytes.length,
        origin: "mobile",
      });
      await page.evaluate(() => window.resourceBrowser.armBarrier());
      const blocked = page.evaluate(() => window.resourceBrowser.flush());
      await page.evaluate(() => window.resourceBrowser.waitBarrier());
      await page.evaluate(() => window.resourceBrowser.cancelBarrier());
      await blocked;
      await port.request({ action: "reopen" });
      await settle();
      for (const record of records) {
        const value = record.reference.slice("tau-resource:".length);
        const nativePath = join(resourceDirectory, "blobs", `${value}.bin`);
        const desktopPath = await sourceFiles.resolve(record.reference);
        if (!desktopPath) throw new Error("desktop attachment unavailable");
        expect(hash(readFileSync(nativePath))).toBe(record.hash);
        expect(hash(readFileSync(desktopPath))).toBe(record.hash);
      }
      await page.evaluate(() => window.resourceBrowser.flush());
      for (const frame of [...desktop.frames()].reverse()) {
        await full.receive(frame);
        await full.receive(frame);
      }
      full.reconcile();
      expect(nativeLogicalRows(db, desktop, policies)).toEqual(desktop.logicalRows());
      expect(nativeLogicalRows(db, full, policies)).toEqual(full.logicalRows());
      expect(db.prepare("SELECT count(*) FROM replica_capture_batches").pluck().get()).toBe(0);
      expect(db.prepare("SELECT count(*) FROM resource_local_files").pluck().get()).toBe(
        records.length
      );
      for (const original of originals)
        expect(hash(readFileSync(original.file))).toBe(original.hash);
      for (const connection of [db, desktop.driver.db, full.driver.db]) {
        expect(connection.pragma("integrity_check", { simple: true })).toBe("ok");
        expect(connection.pragma("foreign_key_check")).toEqual([]);
        const bodies = connection
          .prepare("SELECT content FROM content_snapshots ORDER BY id")
          .pluck()
          .all()
          .join("\n");
        for (const text of baselineBodies) expect(bodies).toContain(text);
        const history = new LibraryHistory(connection);
        for (const edit of edits) {
          const row = connection
            .prepare(
              "SELECT sequence FROM content_history_versions WHERE document_id=? AND json_extract(metadata,'$.operationId')=?"
            )
            .get(edit.documentId, edit.operationId) as { sequence: number | bigint } | undefined;
          if (!row) throw new Error("actual mobile edit operation absent from durable history");
          const document = history.replay(edit.documentId, Number(row.sequence));
          try {
            expect(hash(Y.encodeStateAsUpdate(document))).toBe(edit.stateHash);
            const paragraphs = readNodeDocument(document)
              .content.filter(node => node.type === "paragraph")
              .map(node => (node.children ?? []).map(child => child.text ?? "").join(""))
              .join("\n");
            expect(paragraphs).toBe(edit.expectedText);
            expect(collectNodeDocumentResources(document)).toContain(edit.reference);
          } finally {
            document.destroy();
          }
        }
      }
      expect(errors).toEqual([]);
      const diagnostics = await page.evaluate(() => window.resourceBrowser.diagnostics());
      if (fullLibrary) {
        expect(diagnostics.ordinaryRegistrationRestored).toBe(true);
        expect(diagnostics.ordinaryRegistrationEnrolled).toBe(true);
        expect(diagnostics.registration).toMatchObject({
          actor: configuration.actor,
          phase: "active",
          enabled: true,
        });
      }
      expect(diagnostics.missingParts).toBeGreaterThan(0);
      expect(diagnostics.corruptParts).toBeGreaterThan(0);
      expect(diagnostics.lostUploads).toBe(1);
      await page.evaluate(() => window.resourceBrowser.close());
      await db.backup(join(directory, "final-native.db"));
      const report = {
        directory,
        records,
        originals,
        captureFaults,
        duplicateImports,
        crashes,
        fileBytes: records.reduce((sum, row) => sum + row.bytes, 0),
        diagnostics,
        productionBrowser: true,
        automaticMobileResourceHost: true,
        fullDeclarations: fullLibrary,
        initialBodiesPreserved: fullLibrary,
        unpreparedBaselineRefused: fullLibrary,
        legacySchemaNormalizedBeforeBaseline: fullLibrary,
        unopenedNativeCardPreparedAfterEnrollment: fullLibrary,
        unopenedNativeCardCommitFailureRecovered: fullLibrary,
        unopenedNativeCardPreparedWhilePaused: fullLibrary,
        actualMobileEditHistory: edits,
        factTables: profile.tables.map(table => table.name),
        missingAndBadPartsRecovered: true,
        committedPartsAndReceiptsSurviveCrash: true,
        canceledNativeRequestDrained: true,
        nativeDesktopAndFullReplayEqual: true,
        originalFilesUnchanged: true,
        idleDidNotReadChunksAgain: true,
        fullObjectiveComplete: false,
      };
      writeFileSync(join(directory, "summary.json"), JSON.stringify(report, null, 2));
      writeFileSync(
        resolve("../../output/replica-business/mobile-resource-browser-latest.json"),
        JSON.stringify(report, null, 2)
      );
    } finally {
      await sync?.stop();
      await browser?.close();
      await server.close();
      await relay.close();
      await port.close();
      desktop?.close();
      full?.close();
      if (db.open) db.close();
    }
  },
  process.env.TAU_RESOURCE_GC_WORKER === "1" || process.env.TAU_HISTORY_GC_WORKER === "1"
    ? 120000
    : 900000
);

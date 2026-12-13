// @vitest-environment node
import { expect, it, vi } from "vitest";
vi.mock("electron");
vi.mock("../../main/modules/video-note-index-queue");
import Database from "better-sqlite3";
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { build, createServer } from "vite";
import { chromium } from "@playwright/test";
import schema from "@tau/db-schema/schema/main.sql?raw";
import declarations from "@tau/db-schema/schema/main/60_plugin.replication";
import {
  auditMainReplicationCatalog,
  requireMainReplicationPolicies,
} from "@tau/db-schema/main-replication";
import {
  compileReplicationProfile,
  replicaMetadataPolicies,
  type TablePolicy,
} from "@tau/db-schema/replication";
import { ReplicaStore } from "@tau/database-replication/store";
import { rememberMainReplicaProfile } from "@tau/database-replication/main/profile-material";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { AutomaticReplicaSync } from "@tau/database-replication/transport";
import {
  mainReplicaCaptureTables,
  mainReplicaStoreOptions,
} from "@tau/database-replication/main/storage";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { managedReplicaDatabase } from "../../main/modules/database-replication/managed";
import { ensureMainSchema, initializeReplicaMainSchema } from "../../main/modules/main-schema";
import { desktopReplicaCodecs } from "../../main/modules/database-replication/codecs";
import { contentReplicaProjection } from "../../main/modules/database-replication/content-projection";
import PluginKvTable from "../../main/modules/tables/plugin-kv";
import PluginRecordTable from "../../main/modules/tables/plugin-records";
import PluginEntityTable from "../../main/modules/tables/plugin-entity";
import PluginElementResourcesTable from "../../main/modules/tables/plugin-element-resources";
import { ReplicaResourceFiles } from "../../main/modules/database-replication/resource-files";
import {
  LoopbackReplicaProvider,
  startLocalReplicaRelay,
} from "../../main/modules/database-replication/local-relay";
import { nativeResourcePort } from "./native-resource-port";
import { mountStorage, restrictWorker } from "./native-storage-validation";
import { nativeLogicalRows } from "./table-reference-fixture";
import { pluginTypedInputs } from "./plugin-typed-input";
import type {} from "../../../../mobile/validation/replication/business-entry";

const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const plugin = "capture-business",
  other = "capture-other";
const tables = [
  "plugin_element_resources",
  "plugin_entity_kinds",
  "plugin_kv",
  "plugin_records",
  "plugin_ref_grants",
] as const;
const facts = (db: Database.Database) =>
  tables
    .filter(table => table !== "plugin_ref_grants")
    .map(table => ({
      table,
      rows: db
        .prepare(
          `SELECT ${table === "plugin_records" ? "id,plugin_id,collection,data,create_time,update_time" : "*"} FROM ${table} ORDER BY 1,2`
        )
        .safeIntegers(true)
        .all(),
    }));

it.runIf(process.env.TAU_PLUGIN_DATA_BROWSER === "1")(
  "插件持久值与内部记录按SDK整值契约双向同步，停用和回滚不传授权，旧编辑不复活删除记录",
  async () => {
    const fullProfile = process.env.TAU_STAGE3_BUSINESS_STRESS === "1";
    const typedProfile = process.env.TAU_PLUGIN_TYPED_BROWSER === "1";
    if (typedProfile && !fullProfile)
      throw new Error("Typed plugin inputs require the full declared profile");
    const material = JSON.parse(
      readFileSync(
        resolve("../../output/replica-business/mobile-resource-input-latest.json"),
        "utf8"
      )
    ) as { directory: string };
    const sourceFile = join(material.directory, "main.db"),
      sourceHash = hash(readFileSync(sourceFile));
    const directory = resolve("../../output/replica-business/plugin-data-browser", randomUUID());
    mkdirSync(directory, { recursive: true });
    const source = new Database(sourceFile, { readonly: true, fileMustExist: true }),
      file = join(directory, "main.db");
    await source.backup(file);
    source.close();
    const db = new Database(file);
    ensureMainSchema(db);
    db.pragma("foreign_keys=ON");
    const typedResources: { reference: string; file: string; copy: string; hash: string }[] = [];
    if (typedProfile) {
      const files = join(directory, "original-resources");
      mkdirSync(files);
      for (const row of db.prepare("SELECT blob_id,file_path FROM resource_local_files").all() as {
        blob_id: string;
        file_path: string;
      }[]) {
        const target = join(files, row.blob_id);
        copyFileSync(row.file_path, target);
        expect(hash(readFileSync(target))).toBe(hash(readFileSync(row.file_path)));
        typedResources.push({
          reference: `tau-resource:${row.blob_id}`,
          file: row.file_path,
          copy: target,
          hash: hash(readFileSync(row.file_path)),
        });
        db.prepare("UPDATE resource_local_files SET file_path=? WHERE blob_id=?").run(
          target,
          row.blob_id
        );
      }
    }
    db.prepare("INSERT INTO plugin_kv VALUES(?,?,?,1)").run(
      "legacy-plugin",
      "legacy",
      "not-json\0原始材料 9007199254740993"
    );
    db.exec("INSERT INTO plugin_ref_grants VALUES('capture-business','card','1',1,1)");
    const catalog = readReplicationCatalog(db),
      audit = auditMainReplicationCatalog(catalog);
    expect(requireMainReplicationPolicies(catalog)).toEqual(audit.policies);
    const policies: Record<string, TablePolicy> = fullProfile
      ? audit.policies
      : Object.fromEntries(catalog.map(table => [table.name, { scope: "local" }]));
    if (!fullProfile) for (const name of tables) policies[name] = declarations[name].policy;
    const storeOptions = fullProfile
      ? mainReplicaStoreOptions(policies, { content: contentReplicaProjection })
      : {};
    const profile = await compileReplicationProfile(
      catalog,
      { ...policies, ...replicaMetadataPolicies },
      async bytes => hash(bytes)
    );
    const configuration = {
      sourceId: "library",
      generation: "generation",
      epoch: "plugin-owned-data",
      actor: "native-plugin",
      profileHash: profile.hash,
      tables: fullProfile ? mainReplicaCaptureTables(policies) : tables,
    };
    const scope = { database: "library", configuration };
    const openNative = () =>
      nativeResourcePort(directory, join(directory, "native.log"), {
        executable: process.env.TAU_NATIVE_RESOURCE_EXECUTABLE,
        test: "database::capture::tests::native_capture_ports",
        environment: { TAU_NATIVE_CAPTURE_DB: file },
        marker: "TAU_NATIVE_CAPTURE_REPLY:",
      });
    let port = openNative();
    let desktop: ReplicaStore | undefined,
      full: ReplicaStore | undefined,
      sync: AutomaticReplicaSync | undefined,
      browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    let typed: Awaited<ReturnType<typeof pluginTypedInputs>> | undefined;
    const relay = await startLocalReplicaRelay({ database: join(directory, "relay.db") });
    const site = join(directory, "site");
    await build({
      configFile: false,
      root: resolve("../mobile"),
      logLevel: "error",
      build: {
        outDir: site,
        rolldownOptions: { input: resolve("../mobile/validation/replication/business.html") },
      },
    });
    const server = await createServer({
      configFile: false,
      root: site,
      logLevel: "error",
      plugins: [
        {
          name: "native-plugin-data-verification",
          configureServer(current) {
            mountStorage(current, () => port);
            current.middlewares.use((request, response, next) => {
              if (request.url !== "/replica-native") {
                next();
                return;
              }
              void (async () => {
                try {
                  let raw = "";
                  for await (const chunk of request) raw += String(chunk);
                  const result = await port.request(JSON.parse(raw));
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
    let calls = 0,
      faults = 0,
      reopens = 0;
    const kv = async (key: string, value: unknown, pluginId = plugin, remove = false) => {
      calls++;
      return port.request({
        action: "business",
        kind: "pluginKv",
        request: { pluginId, key, value, remove },
      });
    };
    const own = async <T>(request: Record<string, unknown>, pluginId = plugin): Promise<T> => {
      calls++;
      return port.request<T>({
        action: "business",
        kind: "pluginOwn",
        pluginId,
        request: String(request.method).startsWith("record.")
          ? { storage: { version: 1 }, ...request }
          : request,
      });
    };
    const read = (id: string) =>
      port.request<{ id: string; data: unknown; revision: string; updatedAt: number }>({
        action: "business",
        kind: "readPluginRecord",
        pluginId: plugin,
        request: { method: "record.get", collection: "states", id },
      });
    try {
      for (const resource of typedResources) {
        const reference = await port.request<string>({
          action: "importResource",
          path: resource.copy,
          scope: {
            expectedDatabaseName: "library",
            expectedGeneration: "generation",
            expectedSourceId: "library",
          },
        });
        expect(reference).toBe(resource.reference);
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
      if (fullProfile) baseline.write(db => rememberMainReplicaProfile(db, baseline.profile));
      const checkpoint = baseline.checkpoint();
      baseline.close();
      await db.backup(join(directory, "baseline.db"));
      const create = async (actor: string) => {
        const driver = new ReplicaDriver({}, join(directory, `${actor}.db`));
        if (fullProfile) initializeReplicaMainSchema(driver.db, actor);
        else driver.db.exec(schema);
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
      const store = desktop,
        managed = managedReplicaDatabase(store),
        desktopScope = {
          databaseName: "desktop",
          pluginId: plugin,
          collection: "states",
          storage: { version: 1 },
        };
      store.write(connection =>
        connection.exec("INSERT INTO plugin_ref_grants VALUES('capture-other','card','2',2,2)")
      );
      const grantsNative = db.prepare("SELECT * FROM plugin_ref_grants ORDER BY 1,2,3").all(),
        grantsDesktop = store.driver.db
          .prepare("SELECT * FROM plugin_ref_grants ORDER BY 1,2,3")
          .all();
      const provider = new LoopbackReplicaProvider(relay.url, relay.token);
      const resourceFiles = typedProfile
        ? new ReplicaResourceFiles(store, join(directory, "desktop-files"), provider)
        : undefined;
      sync = new AutomaticReplicaSync(
        store,
        provider,
        1,
        60000,
        resourceFiles && (check => resourceFiles.sync(check))
      );
      await sync.start();
      await server.listen();
      const address = server.httpServer?.address();
      if (!address || typeof address === "string") throw new Error("plugin data server absent");
      browser = await chromium.launch({
        headless: true,
        channel: process.env.TAU_BROWSER_CHANNEL ?? "msedge",
      });
      const page = await browser.newPage(),
        errors: string[] = [];
      await restrictWorker(page, site);
      page.on("pageerror", error => errors.push(error.message));
      await page.goto(`http://127.0.0.1:${address.port}/validation/replication/business.html`);
      await page.waitForFunction(() => Boolean(window.mobileBusiness), {}, { timeout: 30000 });
      const openMobile = () =>
        page.evaluate(input => window.mobileBusiness.open(input), {
          scope,
          options: { policies, maxBatches: 31 },
          relayToken: relay.token,
          synchronizeResources: typedProfile,
        });
      await openMobile();
      const flush = async () => {
        await page.evaluate(() => window.mobileBusiness.flush());
        await sync?.flush();
        await page.evaluate(() => window.mobileBusiness.flush());
      };
      if (typedProfile) {
        const resource = db
          .prepare(
            "SELECT blob_id FROM resource_local_files f WHERE NOT EXISTS(SELECT 1 FROM resource_sync_blacklist b WHERE b.resource_id=f.blob_id) ORDER BY blob_id LIMIT 1"
          )
          .pluck()
          .get() as string | undefined;
        if (!resource) throw new Error("Typed plugin resources absent");
        typed = await pluginTypedInputs({
          directory,
          native: db,
          desktop: store,
          request: value => {
            if (value.action === "business" && value.kind !== "readPluginEntity") calls++;
            return port.request(value);
          },
          flush,
          resource: `tau-resource:${resource}`,
        });
      }
      const deleted: string[] = [];
      for (let round = 0; round < 24; round++) {
        const id = `mobile-record-${round}`,
          initial = { pair: "initial", ordinal: round };
        if (round % 6 === 0) {
          const before = db.prepare("SELECT count(*) FROM plugin_records").pluck().get();
          await port.request({ action: "fail" });
          await expect(
            own({ method: "record.insert", collection: "states", id, data: initial })
          ).rejects.toThrow("native capture fault");
          expect(db.prepare("SELECT count(*) FROM plugin_records").pluck().get()).toBe(before);
          await port.request({ action: "resume" });
          faults++;
        }
        await own({ method: "record.insert", collection: "states", id, data: initial });
        await kv(`separate-${round}`, { origin: "mobile", ordinal: round });
        await kv("settings", { origin: "other-plugin", ordinal: round }, other);
        await own({
          method: "entity.registerKind",
          definition: { kind: "saved-type", label: `旧类型 ${round}`, icon: "<svg></svg>" },
        });
        await flush();
        let nativeRecord = await read(id);
        const previous = nativeRecord.revision;
        nativeRecord = await own({
          method: "record.update",
          collection: "states",
          id,
          data: { pair: "mobile", ordinal: round * 2 },
          expectedRevision: previous,
        });
        await expect(
          own({
            method: "record.update",
            collection: "states",
            id,
            data: { pair: "stale" },
            expectedRevision: previous,
          })
        ).rejects.toThrow("PLUGIN_CONFLICT");
        const desktopCurrent = PluginRecordTable.get(managed, { ...desktopScope, id });
        if (!desktopCurrent) throw new Error("desktop plugin record absent");
        const desktopRecord = PluginRecordTable.update(managed, {
          ...desktopScope,
          id,
          data: { pair: "desktop", ordinal: round * 2 + 1 },
          expectedRevision: desktopCurrent.revision,
        });
        await kv("shared", { origin: "mobile", ordinal: round });
        const nativeKv = db
          .prepare("SELECT value,update_time FROM plugin_kv WHERE plugin_id=? AND key='shared'")
          .get(plugin);
        PluginKvTable.set(managed, {
          databaseName: "desktop",
          pluginId: plugin,
          key: "shared",
          value: JSON.stringify({ origin: "desktop", ordinal: round }),
        });
        const desktopKv = store.driver.db
          .prepare("SELECT value,update_time FROM plugin_kv WHERE plugin_id=? AND key='shared'")
          .safeIntegers(false)
          .get(plugin);
        await own({
          method: "entity.registerKind",
          definition: {
            kind: "saved-type",
            label: `手机类型 ${round}`,
            icon: "<svg data-origin='mobile'></svg>",
          },
        });
        PluginEntityTable.declareKind(managed, {
          databaseName: "desktop",
          pluginId: plugin,
          kind: "saved-type",
          label: `电脑类型 ${round}`,
          icon: "<svg data-origin='desktop'></svg>",
        });
        PluginElementResourcesTable.declare(managed, {
          databaseName: "desktop",
          pluginId: plugin,
          resources: { "capture-image": [{ path: "url", kind: "image" }] },
        });
        PluginRecordTable.insert(managed, {
          ...desktopScope,
          id: `desktop-record-${round}`,
          data: { pair: "desktop-created", ordinal: round },
        });
        await sync.flush();
        if (round % 6 === 1) {
          const before = db.prepare("SELECT data FROM plugin_records WHERE id=?").pluck().get(id);
          await port.request({
            action: "unmanaged",
            sql: "CREATE TEMP TRIGGER fail_plugin_receive BEFORE INSERT ON main.plugin_records BEGIN SELECT RAISE(ABORT,'plugin receive fault');END",
          });
          await expect(page.evaluate(() => window.mobileBusiness.flush())).rejects.toThrow(
            "Native apply refused"
          );
          expect(db.prepare("SELECT data FROM plugin_records WHERE id=?").pluck().get(id)).toBe(
            before
          );
          await port.request({ action: "unmanaged", sql: "DROP TRIGGER fail_plugin_receive" });
          faults++;
        }
        if (round % 6 === 2) {
          await page.evaluate(() => window.mobileBusiness.arm("lost"));
          await expect(page.evaluate(() => window.mobileBusiness.flush())).rejects.toThrow(
            "acknowledgement lost"
          );
          faults++;
        }
        if (round === 11) {
          await page.evaluate(() => window.mobileBusiness.arm("crash"));
          await expect(page.evaluate(() => window.mobileBusiness.flush())).rejects.toThrow(
            "exited 95"
          );
          await expect(port.close()).rejects.toThrow("exited 95");
          port = openNative();
          if (process.env.TAU_STORAGE_FAULT) {
            // 原生进程退出时文件租约随之失效，恢复必须使用全新 Worker。
            await page.evaluate(() => window.mobileBusiness.close());
            await page.reload();
            await page.waitForFunction(() => Boolean(window.mobileBusiness));
            await openMobile();
          }
          faults++;
          reopens++;
        }
        await flush();
        const visible = db
          .prepare("SELECT data,update_time FROM plugin_records WHERE id=?")
          .get(id) as { data: string; update_time: number };
        expect([
          { data: { pair: "mobile", ordinal: round * 2 }, time: nativeRecord.updatedAt },
          { data: { pair: "desktop", ordinal: round * 2 + 1 }, time: desktopRecord.updatedAt },
        ]).toContainEqual({ data: JSON.parse(visible.data), time: visible.update_time });
        const finalKv = db
          .prepare("SELECT value,update_time FROM plugin_kv WHERE plugin_id=? AND key='shared'")
          .get(plugin);
        expect([nativeKv, desktopKv]).toContainEqual(finalKv);
        const kind = db
          .prepare(
            "SELECT label,icon FROM plugin_entity_kinds WHERE plugin_id=? AND kind='saved-type'"
          )
          .get(plugin);
        expect([
          { label: `手机类型 ${round}`, icon: "<svg data-origin='mobile'></svg>" },
          { label: `电脑类型 ${round}`, icon: "<svg data-origin='desktop'></svg>" },
        ]).toContainEqual(kind);
        const sequence = store.driver.db
          .prepare("SELECT count(*) FROM replica_events")
          .pluck()
          .get();
        managed.prepare("UPDATE plugin_records SET orphaned_time=123 WHERE id=?").run(id);
        PluginRecordTable.get(managed, { ...desktopScope, id });
        expect(store.driver.db.prepare("SELECT count(*) FROM replica_events").pluck().get()).toBe(
          sequence
        );
        if (round % 4 === 0) {
          const current = await read(id),
            oldDesktop = PluginRecordTable.get(managed, { ...desktopScope, id });
          if (!oldDesktop) throw new Error("deleted record absent before race");
          PluginRecordTable.update(managed, {
            ...desktopScope,
            id,
            data: { pair: "late-edit" },
            expectedRevision: oldDesktop.revision,
          });
          await own({
            method: "record.delete",
            collection: "states",
            id,
            expectedRevision: current.revision,
          });
          await flush();
          deleted.push(id);
          expect(PluginRecordTable.get(managed, { ...desktopScope, id })).toBeNull();
        }
        if (round % 6 === 0) {
          await kv("resettable", { phase: "before", round });
          await flush();
          PluginKvTable.set(managed, {
            databaseName: "desktop",
            pluginId: plugin,
            key: "resettable",
            value: JSON.stringify({ phase: "stale", round }),
          });
          await kv("resettable", null, plugin, true);
          await flush();
          expect(
            PluginKvTable.get(managed, {
              databaseName: "desktop",
              pluginId: plugin,
              key: "resettable",
            })
          ).toBeNull();
          await kv("resettable", { phase: "after", round });
          await flush();
          expect(
            JSON.parse(
              PluginKvTable.get(managed, {
                databaseName: "desktop",
                pluginId: plugin,
                key: "resettable",
              }) ?? "null"
            )
          ).toEqual({ phase: "after", round });
        }
        if (round % 6 === 5) {
          await port.request({ action: "reopen" });
          reopens++;
          await flush();
        }
        await typed?.step(round);
        expect(facts(db)).toEqual(facts(store.driver.db));
        expect(nativeLogicalRows(db, store, policies)).toEqual(store.logicalRows());
        expect(db.prepare("SELECT * FROM plugin_ref_grants ORDER BY 1,2,3").all()).toEqual(
          grantsNative
        );
        expect(
          store.driver.db.prepare("SELECT * FROM plugin_ref_grants ORDER BY 1,2,3").all()
        ).toEqual(grantsDesktop);
      }
      for (const frame of [...store.frames()].reverse()) {
        await full.receive(frame);
        await full.receive(frame);
      }
      full.reconcile();
      expect(facts(db)).toEqual(facts(full.driver.db));
      expect(nativeLogicalRows(db, full, policies)).toEqual(full.logicalRows());
      for (const id of deleted)
        expect(db.prepare("SELECT count(*) FROM plugin_records WHERE id=?").pluck().get(id)).toBe(
          0
        );
      for (const connection of [db, store.driver.db, full.driver.db]) {
        expect(connection.pragma("integrity_check", { simple: true })).toBe("ok");
        expect(connection.pragma("foreign_key_check")).toEqual([]);
      }
      expect(
        db.prepare("SELECT value FROM plugin_kv WHERE plugin_id='legacy-plugin'").pluck().get()
      ).toBe("not-json\0原始材料 9007199254740993");
      expect(db.prepare("SELECT count(*) FROM replica_capture_batches").pluck().get()).toBe(0);
      expect(errors).toEqual([]);
      expect(hash(readFileSync(sourceFile))).toBe(sourceHash);
      const diagnostics = await page.evaluate(() => window.mobileBusiness.diagnostics());
      await page.evaluate(() => window.mobileBusiness.close());
      await db.backup(join(directory, "final-native.db"));
      const typedResult = typed?.summary();
      const report = {
        directory,
        sourceFile,
        sourceHash,
        sourceUnchanged: true,
        rounds: 24,
        calls,
        faults,
        reopens,
        deleted,
        diagnostics,
        configuration,
        readiness: { total: audit.total, classified: audit.classified, issues: audit.issues },
        productionBrowser: true,
        fullDeclaredProfile: fullProfile,
        wholeValueRevisionPairsKept: true,
        grantsStayLocal: true,
        orphanAdoptionCreatesNoFactEvent: true,
        opaqueValuesKept: true,
        nativeDesktopAndFullReplayEqual: true,
        fullObjectiveComplete: false,
        typedPluginInputs: typedResult && { ...typedResult, resourceRecords: typedResources },
      };
      writeFileSync(join(directory, "summary.json"), JSON.stringify(report, null, 2));
      writeFileSync(
        resolve("../../output/replica-business/plugin-data-browser-latest.json"),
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
      typed?.close();
    }
  },
  900000
);

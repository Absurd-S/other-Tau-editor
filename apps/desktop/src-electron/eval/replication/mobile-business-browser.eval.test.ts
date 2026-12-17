// @vitest-environment node
import { execFileSync } from "node:child_process";
import { expect, it, vi } from "vitest";
vi.mock("electron");
vi.mock("../../main/modules/video-note-index-queue");
import Database from "better-sqlite3";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { build, createServer } from "vite";
import { chromium } from "@playwright/test";
import schema from "@tau/db-schema/schema/main.sql?raw";
import { compileReplicationProfile, replicaMetadataPolicies } from "@tau/db-schema/replication";
import { auditMainReplicationCatalog } from "@tau/db-schema/main-replication";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { ReplicaStore } from "@tau/database-replication/store";
import { nativeLogicalRows } from "./table-reference-fixture";
import SCHEMA_REVISION from "@tau/db-schema/schema/main-version.json";
import { canonicalJson } from "@tau/db-schema/replication";
import {
  parseMainReplicaProfilePath,
  rememberMainReplicaProfile,
} from "@tau/database-replication/main/profile-material";
import { calendarRecordProjection } from "@tau/database-replication/main/calendar-record-projection";
import { mainReplicaStoreOptions } from "@tau/database-replication/main/storage";
import type { ChunkManifest } from "@tau/db-schema/sync-protocol";
import { AutomaticReplicaSync, libraryObjectRoot } from "@tau/database-replication/transport";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { managedReplicaDatabase } from "../../main/modules/database-replication/managed";
import { ensureMainSchema, initializeReplicaMainSchema } from "../../main/modules/main-schema";
import { desktopReplicaCodecs } from "../../main/modules/database-replication/codecs";
import { contentReplicaProjection } from "../../main/modules/database-replication/content-projection";
import CardTable from "../../main/modules/tables/card";
import ContentTable from "../../main/modules/tables/content";
import {
  startLocalReplicaRelay,
  LoopbackReplicaProvider,
} from "../../main/modules/database-replication/local-relay";
import { connectReplicaQueryNotifications } from "../../main/modules/database-replication/live";
import { executeDatabaseCommandWithReads } from "../../main/modules/database-command";
import type {} from "./native-storage-todos";
import TodoItemTable from "../../main/modules/tables/todo-item";
import CalendarEventTable from "../../main/modules/tables/calendar-event";
import { calendarRecordPolicies } from "./calendar-records-fixture";
import { baselineWorker, mountStorage, restrictWorker } from "./native-storage-validation";
import { nativeResourcePort } from "./native-resource-port";
import type { BusinessBrowserFixture } from "../../../../mobile/validation/replication/business-entry";

const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
// 保持同一 HTTP 中继上持续有附件流量。逐文件核对导出原件，重复块仍只上传一次。
async function attachmentTraffic(provider: LoopbackReplicaProvider, source: string, epoch: string) {
  const root = resolve("../../output/replica-business");
  const report = JSON.parse(
    readFileSync(join(root, "mobile-resource-files-latest.json"), "utf8")
  ) as {
    directory: string;
    records: { manifest: ChunkManifest; hash: string; size: number }[];
  };
  if (!resolve(report.directory).startsWith(join(root, "mobile-resource-files") + "/"))
    throw new Error("attachment benchmark input outside isolated output");
  const files = report.records.filter(row => row.size === 256 * 1024 * 1024);
  expect(files.reduce((total, row) => total + row.size, 0)).toBe(10 * 1024 ** 3);
  const parts = files.flatMap(({ manifest, hash }) =>
    manifest.chunks.map((chunk, index) => ({
      ...chunk,
      expected: index === manifest.chunks.length - 1 ? hash : undefined,
    }))
  );
  const uploaded = new Set<string>();
  const key = (digest: string) =>
    libraryObjectRoot(source, epoch) + "resources/chunks/" + digest + ".bin";
  for (const part of parts) {
    if (uploaded.has(part.sha256)) continue;
    if (!/^[a-f0-9]{64}$/.test(part.sha256)) throw new Error("invalid chunk hash");
    const data = readFileSync(
      join(report.directory, "desktop-files/chunks", part.sha256 + ".part")
    );
    expect(hash(data)).toBe(part.sha256);
    await provider.putImmutable(key(part.sha256), data);
    uploaded.add(part.sha256);
  }
  let next = 0,
    digest = createHash("sha256");
  return async (iteration: number) => {
    const started = performance.now();
    let bytes = 0;
    while (next < Math.floor(((iteration + 1) * parts.length) / 100)) {
      const part = parts[next++];
      if (!part) throw new Error("attachment part missing");
      const data = await provider.get(key(part.sha256));
      if (!data || data.length !== part.size || hash(data) !== part.sha256)
        throw new Error("invalid attachment download");
      bytes += data.length;
      digest.update(data);
      if (part.expected) {
        expect(digest.digest("hex")).toBe(part.expected);
        digest = createHash("sha256");
      }
    }
    return { attachmentBytes: bytes, transferMs: performance.now() - started };
  };
}
type Item = {
  id: string;
  revision: string;
  listId?: string;
  parentId?: string | null;
  completed?: boolean;
};
const visible = (db: Database.Database) =>
  db
    .prepare(
      "SELECT c.title calendar,e.title,e.start_utc_ms,e.end_utc_ms FROM calendar_event e JOIN calendar c ON c.id=e.calendar_id WHERE e.title LIKE '%移动业务%' ORDER BY e.title"
    )
    .safeIntegers(true)
    .all();

it.runIf(process.env.TAU_MOBILE_BUSINESS_BROWSER === "1")(
  process.env.TAU_STORAGE_PLAN_ROWS
    ? "构造带原始发件与历史的旧版资料库供升级测试"
    : process.env.TAU_STORAGE_SESSIONS === "1"
      ? "重复冷开后热会话无输入时不产生事件且不再导出主库"
      : "真实资料副本在移动WASM工作线程和Rust主库原位接收任务与日程，业务并发及故障后与完整重放一致",
  async () => {
    const seed = process.env.TAU_STORAGE_PLAN_ROWS;
    const fullProfile = !!seed || process.env.TAU_STAGE3_BUSINESS_STRESS === "1";
    const material = JSON.parse(
      readFileSync(
        resolve("../../output/replica-business/mobile-resource-input-latest.json"),
        "utf8"
      )
    ) as { directory: string };
    const sourceFile = join(material.directory, "main.db"),
      sourceHash = hash(readFileSync(sourceFile));
    const directory = resolve(
      "../../output/replica-business/mobile-business-browser",
      randomUUID()
    );
    mkdirSync(directory, { recursive: true });
    const original = new Database(sourceFile, { readonly: true, fileMustExist: true });
    const file = join(directory, "main.db");
    await original.backup(file);
    original.close();
    const db = new Database(file);
    ensureMainSchema(db);
    db.pragma("foreign_keys=ON");
    if (fullProfile)
      db.transaction(() => {
        const drafts = db
          .prepare(
            "SELECT id,ref_count FROM contents WHERE NOT EXISTS(SELECT 1 FROM cards WHERE content_id=contents.id)"
          )
          .all() as { id: number; ref_count: number }[];
        for (const draft of drafts) {
          if (draft.ref_count !== 1) throw new Error("原生冷写夹具需要单份临时正文持有");
          CardTable.buildCardFromContent(db, draft.id);
          ContentTable.releaseDeferred(db, draft.id);
        }
      })();
    if (seed) {
      // 构造受支持的增材升级输入，所有复制行和原发件均由正式引擎生成。
      const calendarSchema = execFileSync(
        "git",
        ["show", "db0f513c4:packages/db-schema/schema/main/58_calendar_event_records.sql"],
        { encoding: "utf8" }
      );
      db.exec(
        "DROP TRIGGER trg_calendar_records_insert;DROP TRIGGER trg_calendar_records_update;DROP TRIGGER trg_calendar_records_plan_metadata;ALTER TABLE calendar_event_records DROP COLUMN location;"
      );
      db.exec(
        "DROP TRIGGER dc_calendar_event_update;DROP TRIGGER dc_calendar_event_zone_update;DROP INDEX idx_calendar_event_location;ALTER TABLE calendar_event DROP COLUMN location;"
      );
      db.exec(calendarSchema);
      db.exec(
        execFileSync(
          "git",
          ["show", "db0f513c4:packages/db-schema/schema/main/52_data_changes.sql"],
          { encoding: "utf8" }
        )
      );
      db.prepare("UPDATE schema_meta SET value=? WHERE key='main_schema_version'").run(
        String(SCHEMA_REVISION - 1)
      );
      const rows = Number(seed);
      if (!Number.isInteger(rows) || rows < 1 || rows > 610000)
        throw new Error("unbounded fixture");
      db.prepare(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<?) INSERT INTO plugin_kv(plugin_id,key,value,update_time) SELECT 'fixture.reading','books/'||((i-1)/200)||'/pages/'||i,json_object('page',i,'volume',(i-1)/200,'annotation','阅读批注 '||i),i FROM n"
      ).run(rows);
    }
    const retainedTables = [
      "contents",
      "content_documents",
      "content_document_states",
      "content_history_versions",
      "content_history_resources",
      "resource_blobs",
      ...(fullProfile ? ["cards"] : []),
    ];
    const retained = (connection: Database.Database) =>
      retainedTables.map(table => ({
        table,
        rows: Array.from(connection.prepare(`SELECT * FROM "${table}"`).raw().iterate(), row =>
          hash(
            Buffer.from(
              JSON.stringify(row, (_, value) => (typeof value === "bigint" ? String(value) : value))
            )
          )
        ).sort(),
      }));
    const originalRows = retained(db);
    const catalog = readReplicationCatalog(db),
      policies = fullProfile
        ? auditMainReplicationCatalog(catalog).policies
        : calendarRecordPolicies(db),
      codecs = desktopReplicaCodecs,
      storeOptions = fullProfile
        ? mainReplicaStoreOptions(policies, { content: contentReplicaProjection })
        : { projector: calendarRecordProjection };
    const profile = await compileReplicationProfile(
      catalog,
      { ...policies, ...replicaMetadataPolicies },
      async bytes => hash(bytes)
    );
    const tables = catalog
      .filter(
        table =>
          !table.name.startsWith("replica_") &&
          !table.name.startsWith("sqlite_") &&
          !["data_change_log", "data_change_state"].includes(table.name) &&
          table.columns.some(column => column.primaryKey > 0)
      )
      .map(table => table.name)
      .sort();
    const configuration = {
      sourceId: "library",
      generation: "generation",
      epoch: "mobile-business",
      actor: "mobile",
      profileHash: profile.hash,
      tables,
    };
    const scope = { database: "library", configuration };
    const openNative = () =>
      nativeResourcePort(directory, join(directory, "native.log"), {
        test: "database::capture::tests::native_capture_ports",
        environment: { TAU_NATIVE_CAPTURE_DB: file },
        marker: "TAU_NATIVE_CAPTURE_REPLY:",
      });
    let port = openNative();
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    let desktop: ReplicaStore | undefined,
      full: ReplicaStore | undefined,
      outgoing: AutomaticReplicaSync | undefined;
    const relay = await startLocalReplicaRelay({ database: join(directory, "relay.db") });
    const site = join(directory, "site");
    await build({
      configFile: false,
      root: resolve("../mobile"),
      ...baselineWorker(),
      logLevel: "error",
      build: {
        outDir: site,
        rolldownOptions: { input: resolve("../mobile/validation/replication/business.html") },
      },
    });
    const nativeLeases = new WeakSet<object>();
    const serve = (activePort: () => typeof port) =>
      createServer({
        configFile: false,
        root: site,
        logLevel: "error",
        plugins: [
          {
            name: "native-business-verification",
            configureServer(current) {
              mountStorage(current, activePort);
              current.middlewares.use((request, response, next) => {
                if (request.url !== "/replica-native") {
                  next();
                  return;
                }
                void (async () => {
                  try {
                    let raw = "";
                    for await (const chunk of request) raw += String(chunk);
                    const input = JSON.parse(raw) as {
                      action: string;
                      payload?: { command?: string };
                    };
                    const currentPort = activePort();
                    const result = await currentPort.request(input);
                    if (input.action === "storage" && input.payload?.command === "open")
                      nativeLeases.add(currentPort);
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
          host: "127.0.0.1",
          port: 0,
          proxy: { "/objects": relay.url, "/changes": relay.url },
        },
      });
    const server = await serve(() => port);
    let actions = 0,
      faults = 0,
      reopens = 0;
    const call = <T>(kind: string, request: Record<string, unknown>) => {
      actions++;
      return port.request<T>({ action: "business", kind, request });
    };
    try {
      await port.request({ action: "configure", configuration });
      const baseline = await ReplicaStore.open(
        new ReplicaDriver({}, file),
        { source: "library", epoch: configuration.epoch, actor: "mobile" },
        policies,
        undefined,
        undefined,
        codecs,
        storeOptions
      );
      if (fullProfile) baseline.write(db => rememberMainReplicaProfile(db, baseline.profile));
      if (seed) {
        baseline.write(db => {
          const path = parseMainReplicaProfilePath(undefined, {
            ...configuration,
            schemaRevision: SCHEMA_REVISION - 1,
          });
          db.prepare(
            "INSERT INTO schema_meta(key,value,updated_at) VALUES('replica:profile-path',?,1)"
          ).run(canonicalJson(path));
          db.exec("INSERT INTO home_panel_layout VALUES('native-upgrade-input',10,0,1)");
        });
        expect(
          Number(db.prepare("SELECT count(*) FROM replica_rows").pluck().get())
        ).toBeGreaterThanOrEqual(Number(seed));
        expect(
          Number(db.prepare("SELECT count(*) FROM replica_outbox").pluck().get())
        ).toBeGreaterThan(0);
        baseline.close();
        writeFileSync(
          resolve("../../output/native/plan-" + seed + ".json"),
          JSON.stringify({ file, directory })
        );
        return;
      }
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
          codecs,
          { ...storeOptions, eventWindow: actor === "full" ? false : undefined }
        );
      };
      desktop = await create("desktop");
      full = await create("full");
      const store = desktop,
        managed = managedReplicaDatabase(store);
      outgoing = new AutomaticReplicaSync(
        store,
        new LoopbackReplicaProvider(relay.url, relay.token),
        1,
        60000
      );
      await outgoing.start();
      await server.listen();
      const address = server.httpServer?.address();
      if (!address || typeof address === "string") throw new Error("business server absent");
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
      const fixture: BusinessBrowserFixture = {
        scope,
        options: { policies, maxBatches: 31 },
        relayToken: relay.token,
      };
      await page.evaluate(value => window.mobileBusiness.open(value), fixture);
      expect(nativeLeases.has(port)).toBe(Boolean(process.env.TAU_STORAGE_FAULT));
      const flush = async () => {
        await page.evaluate(() => window.mobileBusiness.flush());
        await outgoing?.flush();
        await page.evaluate(() => window.mobileBusiness.flush());
      };
      const groupA = await call<Item>("directory", {
        entity: "todo-list",
        action: "create",
        requestId: "mobile-A",
        input: { title: "移动业务 A" },
      });
      const groupB = await call<Item>("directory", {
        entity: "todo-list",
        action: "create",
        requestId: "mobile-B",
        input: { title: "移动业务 B" },
      });
      const calendar = await call<Item>("directory", {
        entity: "calendar",
        action: "create",
        requestId: "mobile-calendar",
        input: { title: "移动业务日历" },
      });
      await flush();
      if (process.env.TAU_STORAGE_TWO_LIBRARIES === "1") {
        // 同名库使用不同来源与代次，交替重建 Worker 后不能沿用上一份库的捕获和发布状态。
        const samples = join(directory, "switches.jsonl");
        console.info("library-switches", samples);
        const secondFile = join(directory, "different.db");
        const second = new Database(secondFile);
        second.exec(schema);
        second.exec(
          "INSERT INTO library_identity VALUES(1,'distinct','base',NULL,1);INSERT INTO schema_meta VALUES('local_generation','generation-b',1)"
        );
        const different = {
          ...configuration,
          sourceId: "distinct",
          generation: "generation-b",
          epoch: "separate",
          actor: "mobile-b",
        };
        const first = port;
        const other = nativeResourcePort(directory, join(directory, "different.log"), {
          test: "database::capture::tests::native_capture_ports",
          environment: { TAU_NATIVE_CAPTURE_DB: secondFile },
          marker: "TAU_NATIVE_CAPTURE_REPLY:",
        });
        const state = (connection: Database.Database) => ({
          owner: connection
            .prepare("SELECT source_id,epoch,actor_id,next_sequence,lamport FROM replica_state")
            .get(),
          events: connection
            .prepare(
              "SELECT id,actor,sequence,hex(payload) AS payload FROM replica_events ORDER BY id"
            )
            .all(),
          pending: connection
            .prepare("SELECT event_id FROM replica_outbox ORDER BY event_id")
            .all(),
          lists: connection.prepare("SELECT title FROM todo_group ORDER BY title").all(),
        });
        try {
          await other.request({ action: "configure", configuration: different });
          const separate = await ReplicaStore.open(
            new ReplicaDriver({}, secondFile),
            { source: different.sourceId, epoch: different.epoch, actor: different.actor },
            policies,
            undefined,
            undefined,
            codecs,
            storeOptions
          );
          try {
            separate.write(sql =>
              sql
                .prepare(
                  "INSERT INTO todo_group(title,create_time,update_time) VALUES('第二个独立资料库',1,1)"
                )
                .run()
            );
          } finally {
            separate.close();
          }
          await page.evaluate(() => window.mobileBusiness.close());
          const original = state(db),
            another = state(second);
          expect(original.events.length).toBeGreaterThan(0);
          expect(another.events.length).toBeGreaterThan(0);
          expect(another.lists).not.toEqual(original.lists);
          for (let i = 1; i <= 100; i++) {
            port = i % 2 ? other : first;
            await page.reload();
            await page.waitForFunction(() => Boolean(window.mobileBusiness));
            const started = performance.now();
            await page.evaluate(value => window.mobileBusiness.open(value), {
              ...fixture,
              scope: i % 2 ? { database: "library", configuration: different } : scope,
            });
            await page.evaluate(() => window.mobileBusiness.flush());
            const health = await page.evaluate(() => window.mobileBusiness.diagnostics());
            expect(health.status?.phase).toBe("idle");
            await page.evaluate(() => window.mobileBusiness.close());
            expect(state(db)).toEqual(original);
            expect(state(second)).toEqual(another);
            expect(await port.request({ action: "snapshotInventory" })).toBe(0);
            expect(await port.request({ action: "bootstrapStreamInventory" })).toBe(0);
            const work = join(directory, i % 2 ? "different.storage" : "main.storage", "work");
            expect(readdirSync(work)).toEqual([]);
            appendFileSync(
              samples,
              JSON.stringify({
                i,
                elapsedMs: performance.now() - started,
                events: (i % 2 ? another : original).events.length,
              }) + "\n"
            );
          }
          for (const connection of [db, second]) {
            expect(connection.pragma("integrity_check", { simple: true })).toBe("ok");
            expect(connection.pragma("foreign_key_check")).toEqual([]);
          }
          expect(errors).toEqual([]);
          expect(hash(readFileSync(sourceFile))).toBe(sourceHash);
        } finally {
          port = first;
          await other.close();
          second.close();
        }
        return;
      }
      if (process.env.TAU_STORAGE_SESSIONS === "1") {
        const samples = join(directory, "sessions.jsonl");
        console.info("session-samples", samples);
        const state = () =>
          db
            .prepare(
              "SELECT id,actor,sequence,hex(payload) AS payload FROM replica_events ORDER BY id"
            )
            .all();
        const events = state();
        expect(events.length).toBeGreaterThan(0);
        let exports = 0,
          calls = 0;
        page.on("request", request => {
          if (new URL(request.url()).pathname !== "/replica-native" || request.method() !== "POST")
            return;
          calls++;
          const action = request.postDataJSON().action;
          if (action === "snapshotOpen" || action === "snapshot") exports++;
        });
        for (let i = 0; i < 5; i++) {
          await page.evaluate(() => window.mobileBusiness.close());
          await page.reload();
          await page.waitForFunction(() => Boolean(window.mobileBusiness));
          const before = calls;
          const started = performance.now();
          await page.evaluate(value => window.mobileBusiness.open(value), fixture);
          const opened = performance.now();
          await page.evaluate(() => window.mobileBusiness.flush());
          const ready = performance.now(),
            coldCalls = calls - before,
            snapshots = exports;
          await page.evaluate(() => window.mobileBusiness.flush());
          const warmMs = performance.now() - ready;
          expect(exports).toBe(snapshots);
          expect(state()).toEqual(events);
          expect(nativeLogicalRows(db, store, policies)).toEqual(store.logicalRows());
          appendFileSync(
            samples,
            JSON.stringify({
              i,
              openMs: opened - started,
              readyMs: ready - started,
              warmMs,
              coldCalls,
              warmCalls: calls - before - coldCalls,
              events: events.length,
              additionalSnapshots: exports - snapshots,
            }) + "\n"
          );
        }
        await page.evaluate(() => window.mobileBusiness.close());
        expect(errors).toEqual([]);
        expect(hash(readFileSync(sourceFile))).toBe(sourceHash);
        return;
      }
      if (process.env.TAU_STORAGE_MIXED === "1") {
        const secondFile = join(directory, "second.db");
        const secondConfig = {
          ...configuration,
          actor: "other-mobile",
          generation: "other-generation",
        };
        const otherDb = new Database(secondFile);
        otherDb.exec(schema);
        otherDb.exec(
          "INSERT INTO library_identity VALUES(1,'library','base',NULL,1);INSERT INTO schema_meta VALUES('local_generation','other-generation',1)"
        );
        const other = nativeResourcePort(directory, join(directory, "other-native.log"), {
          test: "database::capture::tests::native_capture_ports",
          environment: { TAU_NATIVE_CAPTURE_DB: secondFile },
          marker: "TAU_NATIVE_CAPTURE_REPLY:",
        });
        const secondServer = await serve(() => other);
        try {
          await other.request({ action: "configure", configuration: secondConfig });
          const start = await ReplicaStore.open(
            new ReplicaDriver({}, secondFile),
            {
              source: configuration.sourceId,
              epoch: configuration.epoch,
              actor: secondConfig.actor,
            },
            policies,
            checkpoint,
            undefined,
            codecs,
            storeOptions
          );
          start.close();
          await secondServer.listen();
          const endpoint = secondServer.httpServer?.address();
          if (!endpoint || typeof endpoint === "string") throw new Error("secondary server absent");
          const outcomes: { backend: string; index: number; events: unknown }[] = [];
          for (const backend of ["opfs", "native", "opfs"]) {
            const before = otherDb.prepare("SELECT actor_id FROM replica_state").pluck().get();
            nativeLeases.delete(other);
            const secondary = await browser.newPage();
            if (backend === "native") await restrictWorker(secondary, site);
            await secondary.goto(
              `http://127.0.0.1:${endpoint.port}/validation/replication/business.html`
            );
            await secondary.waitForFunction(() => Boolean(window.mobileBusiness));
            await secondary.evaluate(value => window.mobileBusiness.open(value), {
              ...fixture,
              scope: { database: "library", configuration: secondConfig },
            });
            expect(nativeLeases.has(other)).toBe(backend === "native");
            const index = outcomes.length;
            const secondGroup = await other.request<Item>({
              action: "business",
              kind: "directory",
              request: {
                action: "create",
                entity: "todo-list",
                requestId: "cross-list-" + index,
                input: { title: "独立清单 " + index },
              },
            });
            await Promise.all([
              call("todo", {
                action: "create",
                requestId: "first-" + index,
                input: { title: "本机 " + index, listId: groupA.id },
              }),
              other.request({
                action: "business",
                kind: "todo",
                request: {
                  action: "create",
                  requestId: "other-" + index,
                  input: { title: "另一端 " + index, listId: secondGroup.id },
                },
              }),
              Promise.resolve().then(() =>
                store.write(sql =>
                  sql
                    .prepare(
                      "INSERT INTO todo_item(group_id,title,create_time,update_time) SELECT id,?,1,1 FROM todo_group WHERE title='移动业务 A'"
                    )
                    .run("电脑 " + index)
                )
              ),
            ]);
            for (let pass = 0; pass < 3; pass++) {
              await flush();
              await secondary.evaluate(() => window.mobileBusiness.flush());
            }
            expect(nativeLogicalRows(otherDb, store, policies)).toEqual(store.logicalRows());
            expect(nativeLogicalRows(db, store, policies)).toEqual(store.logicalRows());
            const ledger = (connection: Database.Database) => ({
              events: connection
                .prepare(
                  "SELECT id,actor,sequence,lamport,payload,equivocated FROM replica_events ORDER BY id"
                )
                .safeIntegers()
                .all(),
              groups: connection
                .prepare("SELECT id,manifest FROM replica_publications ORDER BY id")
                .all(),
              watermarks: connection
                .prepare(
                  "SELECT actor,max(sequence) AS seq FROM replica_events GROUP BY actor ORDER BY actor"
                )
                .safeIntegers()
                .all(),
            });
            const expected = ledger(store.driver.db);
            expect(expected.groups.length).toBeGreaterThan(0);
            for (const connection of [db, otherDb, store.driver.db]) {
              expect(ledger(connection)).toEqual(expected);
              for (const prefix of ["本机 ", "另一端 ", "电脑 "])
                expect(
                  Number(
                    connection
                      .prepare("SELECT count(*) FROM todo_item WHERE title=?")
                      .pluck()
                      .get(prefix + index)
                  )
                ).toBe(1);
              expect(connection.pragma("integrity_check", { simple: true })).toBe("ok");
              expect(connection.pragma("foreign_key_check")).toEqual([]);
            }
            await secondary.evaluate(() => window.mobileBusiness.close());
            await secondary.close();
            expect(otherDb.prepare("SELECT actor_id FROM replica_state").pluck().get()).toBe(
              before
            );
            expect(
              otherDb.prepare("SELECT count(*) FROM replica_capture_batches").pluck().get()
            ).toBe(0);
            outcomes.push({
              backend,
              index,
              events: otherDb.prepare("SELECT count(*) FROM replica_events").pluck().get(),
            });
            writeFileSync(join(directory, "mixed.json"), JSON.stringify(outcomes));
          }
        } finally {
          await secondServer.close();
          await other.close();
          otherDb.close();
        }
      }
      if (process.env.TAU_STORAGE_LATENCY === "1") {
        const traffic =
          process.env.TAU_STORAGE_BACKGROUND === "1"
            ? await attachmentTraffic(
                new LoopbackReplicaProvider(relay.url, relay.token),
                configuration.sourceId,
                configuration.epoch
              )
            : undefined;
        const samples = join(directory, "todo-query.jsonl");
        console.info("todo-query", samples);
        let item = await call<Item>("todo", {
          action: "create",
          requestId: "isolated-latency",
          input: { title: "核验增量", listId: groupA.id },
        });
        await flush();
        const matching = managed.prepare("SELECT id FROM todo_item WHERE title=?").pluck();
        const target = matching.get("核验增量");
        if (!target) throw new Error("desktop did not receive target");
        const view = await browser.newPage();
        view.on("pageerror", error => console.error("Todo renderer", error.message));
        view.on("console", event => {
          if (event.type() === "error") console.error("Todo renderer", event.text());
        });
        const connection = { databaseName: "desktop.db", connectionId: randomUUID() };
        const painted = new Map<string, { at: number; longestTask: number }>();
        const queried = new Map<string, number>();
        const ui = await build({
          configFile: false,
          logLevel: "error",
          define: { "process.env.NODE_ENV": JSON.stringify("production") },
          build: {
            write: false,
            lib: {
              entry: resolve("src-electron/eval/replication/native-storage-todos.ts"),
              name: "Todos",
              formats: ["iife"],
            },
          },
        });
        const bundle = Array.isArray(ui) ? ui[0] : ui;
        if (!bundle || !("output" in bundle)) throw new Error("待办界面无构建产物");
        const chunk = bundle.output.find(entry => entry.type === "chunk");
        if (!chunk || chunk.type !== "chunk") throw new Error("待办验证界面构建失败");
        const readTodos = async () => {
          const result = await executeDatabaseCommandWithReads(store.driver.db, connection, () =>
            TodoItemTable.listItemsByType(store.driver.db, { type: "all" }).map(
              ({ id, title }) => ({ id, title })
            )
          );
          if (!result.receipt.tables?.includes("main.todo_item"))
            throw new Error("待办查询缺少实际依赖");
          for (const row of result.value)
            if (!queried.has(row.title)) queried.set(row.title, performance.now());
          return result;
        };
        await view.exposeFunction("readReplicaTodos", readTodos);
        await view.exposeFunction("replicaTodoPainted", (titles: string[], longestTask: number) => {
          for (const title of titles)
            if (!painted.has(title)) painted.set(title, { at: performance.now(), longestTask });
        });
        expect((await readTodos()).value.some(row => row.title === "核验增量")).toBe(true);
        await view.addScriptTag({ content: chunk.code });
        await view.evaluate(scope => window.mountReplicaTodos(scope), connection);
        await vi.waitFor(() => expect(painted.has("核验增量")).toBe(true), { timeout: 30000 });
        const disconnect = connectReplicaQueryNotifications(store, connection, notice => {
          void view.evaluate(event => window.notifyReplicaTodos(event), notice);
        });
        try {
          for (let index = 0; index < 100; index++) {
            const title = "核验增量 " + index;
            const started = performance.now();
            item = await call<Item>("todo", {
              action: "update",
              id: item.id,
              expectedRevision: item.revision,
              patch: { title },
            });
            const committed = performance.now();
            const [transfer] = await Promise.all([
              traffic?.(index),
              page.evaluate(() => window.mobileBusiness.flush()).then(() => outgoing?.flush()),
            ]);
            expect(matching.get(title)).toBe(target);
            await vi.waitFor(() => expect(painted.has(title)).toBe(true), { timeout: 30000 });
            const sample = painted.get(title);
            const query = queried.get(title);
            if (!sample || !query || query < committed || sample.at < query)
              throw new Error("待办刷新顺序错误");
            appendFileSync(
              samples,
              JSON.stringify({
                index,
                writeMs: committed - started,
                queryMs: query - committed,
                visibleMs: sample.at - committed,
                ...transfer,
                longestTaskMs: sample.longestTask,
                backend: process.env.TAU_STORAGE_BASELINE
                  ? "baseline"
                  : process.env.TAU_STORAGE_FAULT
                    ? "native"
                    : "opfs",
              }) + "\n"
            );
          }
        } finally {
          disconnect();
          await view.close();
        }
        const noEdits = () => db.prepare("SELECT count(*) FROM replica_events").pluck().get();
        const before = noEdits();
        await flush();
        expect(noEdits()).toBe(before);
      }
      for (let round = 0; round < 12; round++) {
        const request = {
          action: "create",
          requestId: `mobile-parent-${round}`,
          input: { title: `手机父任务 ${round}`, listId: groupA.id, priority: "high" },
        };
        if (round % 4 === 0) {
          const before = db.prepare("SELECT count(*) FROM replica_capture_batches").pluck().get();
          await port.request({ action: "fail" });
          await expect(call("todo", request)).rejects.toThrow("native capture fault");
          expect(db.prepare("SELECT count(*) FROM replica_capture_batches").pluck().get()).toBe(
            before
          );
          await port.request({ action: "resume" });
          faults++;
        }
        let parent = await call<Item>("todo", request);
        const child = await call<Item>("todo", {
          action: "create",
          requestId: `mobile-child-${round}`,
          input: { title: `手机子任务 ${round}`, listId: groupA.id, parentId: parent.id },
        });
        parent = await port.request<Item>({ action: "business", kind: "readTodo", id: parent.id });
        parent = await call<Item>("todo", {
          action: "update",
          id: parent.id,
          expectedRevision: parent.revision,
          patch: { listId: groupB.id },
        });
        parent = await call<Item>("todo", {
          action: "complete",
          id: parent.id,
          expectedRevision: parent.revision,
          completed: true,
        });
        expect(
          (await port.request<Item>({ action: "business", kind: "readTodo", id: child.id }))
            .completed
        ).toBe(true);
        parent = await call<Item>("todo", {
          action: "complete",
          id: parent.id,
          expectedRevision: parent.revision,
          completed: false,
        });
        const event = await call<Item>("calendar", {
          action: "create",
          requestId: `mobile-event-${round}`,
          input: {
            calendarId: calendar.id,
            title: `手机移动业务 ${round}`,
            start: "2026-12-01T10:00:00Z",
            end: "2026-12-01T11:00:00Z",
            allDay: false,
          },
        });
        await flush();
        const parentId = Number(
          store.driver.db
            .prepare("SELECT id FROM todo_item WHERE title=?")
            .pluck()
            .get(`手机父任务 ${round}`)
        );
        TodoItemTable.updateItem(managed, { id: parentId, priority: "low", tags: ["电脑并发"] });
        const row = managed
          .prepare(
            "SELECT id,calendar_id,detail_content_id,start_date,end_date,start_time,end_time,all_day FROM calendar_event WHERE title=?"
          )
          .get(`手机移动业务 ${round}`) as {
          id: number;
          calendar_id: number;
          detail_content_id: number;
          start_date: number;
          end_date: number | null;
          start_time: number | null;
          end_time: number | null;
          all_day: number;
        };
        CalendarEventTable.updateEvent(
          managed,
          {
            id: row.id,
            calendarId: row.calendar_id,
            title: `电脑移动业务 ${round}`,
            detailContentId: row.detail_content_id,
            startDate: row.start_date,
            endDate: row.end_date,
            startTime: row.start_time,
            endTime: row.end_time,
            allDay: Boolean(row.all_day),
            color: null,
          },
          false
        );
        parent = await port.request<Item>({ action: "business", kind: "readTodo", id: parent.id });
        await call<Item>("todo", {
          action: "update",
          id: parent.id,
          expectedRevision: parent.revision,
          patch: { title: `手机父任务 已改名 ${round}` },
        });
        const changedEvent = await port.request<Item>({
          action: "business",
          kind: "readEvent",
          id: event.id,
        });
        await call<Item>("calendar", {
          action: "update",
          id: event.id,
          expectedRevision: changedEvent.revision,
          patch: { start: "2026-12-02T10:00:00Z", end: "2026-12-02T12:00:00Z", allDay: false },
        });
        await outgoing.flush();
        if (round % 4 === 0) {
          const before = visible(db);
          await port.request({
            action: "unmanaged",
            sql: "CREATE TEMP TRIGGER fail_business_receive BEFORE UPDATE ON main.calendar_event WHEN NEW.title LIKE '电脑移动业务%' BEGIN SELECT RAISE(ABORT,'business receive fault');END",
          });
          await expect(page.evaluate(() => window.mobileBusiness.flush())).rejects.toThrow(
            "Native apply refused"
          );
          expect(visible(db)).toEqual(before);
          await port.request({ action: "unmanaged", sql: "DROP TRIGGER fail_business_receive" });
          faults++;
        }
        if (round % 4 === 1) {
          // 调度器会排空抢先写入后重试一次。核对真实编辑与远端安装都只提交一次。
          const order = db.prepare("SELECT sort_index FROM todo_item WHERE id=?").pluck();
          const before = Number(order.get(parent.id));
          await page.evaluate(() => window.mobileBusiness.arm("late"));
          await page.evaluate(() => window.mobileBusiness.flush());
          expect(Number(order.get(parent.id))).toBe(before + 1);
          expect(db.prepare("SELECT 1 FROM replica_capture_batches LIMIT 1").get()).toBeUndefined();
          expect(visible(db)).toEqual(visible(store.driver.db));
          faults++;
        }
        if (round % 4 === 2) {
          await page.evaluate(() => window.mobileBusiness.arm("lost"));
          await expect(page.evaluate(() => window.mobileBusiness.flush())).rejects.toThrow(
            "acknowledgement lost"
          );
          faults++;
        }
        if (round === 7) {
          await page.evaluate(() => window.mobileBusiness.arm("crash"));
          await expect(page.evaluate(() => window.mobileBusiness.flush())).rejects.toThrow(
            "exited 95"
          );
          await port.close().catch(error => {
            if (!(error instanceof Error) || !error.message.includes("exited 95")) throw error;
          });
          port = openNative();
          if (process.env.TAU_STORAGE_FAULT) {
            await page.evaluate(() => window.mobileBusiness.close());
            await page.reload();
            await page.waitForFunction(() => Boolean(window.mobileBusiness));
            await page.evaluate(value => window.mobileBusiness.open(value), fixture);
          }
          faults++;
          reopens++;
        }
        await flush();
        if (round % 3 === 0) {
          const current = await port.request<Item>({
            action: "business",
            kind: "readEvent",
            id: event.id,
          });
          await call("calendar", {
            action: "delete",
            id: event.id,
            expectedRevision: current.revision,
          });
          await flush();
          expect(
            store.driver.db
              .prepare("SELECT count(*) FROM calendar_event WHERE title=?")
              .pluck()
              .get(`电脑移动业务 ${round}`)
          ).toBe(0n);
        }
        if (round % 4 === 3) {
          await port.request({ action: "reopen" });
          reopens++;
          await flush();
        }
        expect(visible(db)).toEqual(visible(store.driver.db));
        expect(nativeLogicalRows(db, store, policies)).toEqual(store.logicalRows());
        const concurrent = db
          .prepare("SELECT priority,tags FROM todo_item WHERE title=?")
          .get(`手机父任务 已改名 ${round}`) as { priority: string; tags: string };
        expect(concurrent.priority).toBe("low");
        expect(JSON.parse(concurrent.tags)).toEqual(["电脑并发"]);
      }
      for (const frame of [...store.frames()].reverse()) {
        await full.receive(frame);
        await full.receive(frame);
      }
      full.reconcile();
      expect(nativeLogicalRows(db, full, policies)).toEqual(full.logicalRows());
      expect(visible(db)).toEqual(visible(full.driver.db));
      expect(retained(db)).toEqual(originalRows);
      expect(db.prepare("SELECT count(*) FROM replica_capture_batches").pluck().get()).toBe(0);
      for (const connection of [db, store.driver.db, full.driver.db]) {
        expect(connection.pragma("integrity_check", { simple: true })).toBe("ok");
        expect(connection.pragma("foreign_key_check")).toEqual([]);
      }
      expect(hash(readFileSync(sourceFile))).toBe(sourceHash);
      expect(errors).toEqual([]);
      const diagnostics = await page.evaluate(() => window.mobileBusiness.diagnostics());
      await page.evaluate(() => window.mobileBusiness.close());
      await db.backup(join(directory, "final-native.db"));
      const report = {
        directory,
        sourceFile,
        sourceHash,
        rounds: 12,
        actions,
        faults,
        reopens,
        configuration,
        diagnostics,
        originalBodiesAndHistoryKept: true,
        nativeDesktopAndFullReplayEqual: true,
        productionBrowser: true,
        calendarAndTodoProfileOnly: !fullProfile,
        fullDeclaredProfile: fullProfile,
        fullObjectiveComplete: false,
      };
      writeFileSync(join(directory, "summary.json"), JSON.stringify(report, null, 2));
      writeFileSync(
        resolve("../../output/replica-business/mobile-business-browser-latest.json"),
        JSON.stringify(report, null, 2)
      );
    } finally {
      await outgoing?.stop();
      await browser?.close();
      await server.close();
      await relay.close();
      await port.close();
      desktop?.close();
      full?.close();
      if (db.open) db.close();
    }
  },
  process.env.TAU_STORAGE_PLAN_ROWS
    ? 5400000
    : process.env.TAU_STORAGE_LATENCY === "1" ||
        process.env.TAU_STORAGE_MIXED === "1" ||
        process.env.TAU_STORAGE_TWO_LIBRARIES === "1"
      ? 1800000
      : 600000
);

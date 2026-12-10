// @vitest-environment node
import { expect, it, vi } from "vitest";
vi.mock("electron");
vi.mock("../../main/modules/video-note-index-queue");
import Database from "better-sqlite3";
import { createHash, randomUUID } from "node:crypto";
import { Session } from "node:inspector/promises";
import {
  constants,
  appendFileSync,
  copyFileSync,
  createReadStream,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { build, preview } from "vite";
import { chromium } from "@playwright/test";
import SCHEMA_REVISION from "@tau/db-schema/schema/main-version.json";
import { auditMainReplicationCatalog } from "@tau/db-schema/main-replication";
import { prepareContentContract } from "@tau/db-schema/content-contracts";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import {
  describeMainReplicaSchemaHistory,
  recoverMainReplicaProfilePath,
  type ProfileAnchor,
} from "@tau/database-replication/main/profile-material";
import { mainReplicaStoreOptions } from "@tau/database-replication/main/storage";
import { ReplicaStore } from "@tau/database-replication/store";
import { AutomaticReplicaSync, type ReplicaDataScope } from "@tau/database-replication/transport";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { managedReplicaDatabase } from "../../main/modules/database-replication/managed";
import { ReplicaResourceFiles } from "../../main/modules/database-replication/resource-files";
import { desktopReplicaCodecs } from "../../main/modules/database-replication/codecs";
import { contentReplicaProjection } from "../../main/modules/database-replication/content-projection";
import {
  LoopbackReplicaProvider,
  startLocalReplicaRelay,
} from "../../main/modules/database-replication/local-relay";
import TodoItemTable from "../../main/modules/tables/todo-item";
import DataTableTable from "../../main/modules/tables/data-table";
import CalendarEventTable from "../../main/modules/tables/calendar-event";
import CalendarTable from "../../main/modules/tables/calendar";
import { nativeResourceDirectory, nativeResourcePort } from "./native-resource-port";
import type { BusinessBrowserFixture } from "../../../../mobile/validation/replication/business-entry";
import type { CapturedSourceConfiguration } from "@tau/database-replication/captured-source";
import type { ContentDetailResponse } from "../../../../mobile/src/types";
import { ordinary } from "./table-reference-fixture";

async function sha256(file: string) {
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  return hash.digest("hex");
}
function isolated(file: string) {
  const path = resolve(file),
    within = relative(resolve("../../output/replica-business"), path);
  if (isAbsolute(within) || within.startsWith(".."))
    throw new Error("full business pressure requires isolated validation material");
  return path;
}
async function backup(source: string, target: string) {
  const db = new Database(isolated(source), { readonly: true, fileMustExist: true });
  try {
    const cookie = Number(db.pragma("schema_version", { simple: true }));
    await db.backup(target);
    const copy = new Database(target);
    try {
      // backup 会重建结构计数，原捕获配置仍必须绑定同一结构。
      copy.unsafeMode(true);
      copy.pragma(`schema_version=${cookie}`);
    } finally {
      copy.close();
    }
  } finally {
    db.close();
  }
}
function binding(db: Database.Database) {
  const configuration = JSON.parse(
    db.prepare("SELECT configuration FROM replica_capture_state").pluck().get() as string
  ) as CapturedSourceConfiguration;
  const path = JSON.parse(
    db
      .prepare("SELECT value FROM schema_meta WHERE key='replica:profile-path'")
      .pluck()
      .get() as string
  ) as { steps: ReplicaDataScope[] };
  const origin = path.steps[0];
  if (!origin) throw new Error("existing profile origin is missing");
  const anchor: ProfileAnchor = {
    ...configuration,
    profileHash: origin.profile,
    schemaRevision: origin.schemaRevision,
    dataScope: origin,
  };
  return { configuration, anchor, dataScope: origin };
}
type Item = { id: string; revision: string; completed?: boolean };
const fullBusinessTimeoutMs = 7200000;

async function quickBody(text: string) {
  const paragraph = await prepareContentContract("test.full-library-body", {
    type: "paragraph",
    dataVersion: 1,
    kind: "block",
    isVoid: false,
  });
  return {
    content: [
      { type: "paragraph", tauContract: paragraph.id, children: [{ type: "formatted", text }] },
    ],
    contracts: { [paragraph.id]: paragraph.contract },
    count: text.length,
  };
}

async function editNativeBody(
  port: ReturnType<typeof nativeResourcePort>,
  contentId: number,
  configuration: CapturedSourceConfiguration,
  text: string
) {
  const { detail } = await port.request<{ detail: ContentDetailResponse }>({
    action: "readContent",
    id: contentId,
  });
  const content = structuredClone(detail.content),
    paragraph = content[0];
  if (!paragraph || !("children" in paragraph)) throw new Error("new paragraph absent");
  const leaf = paragraph.children[0];
  if (!leaf || !("text" in leaf)) throw new Error("new paragraph text absent");
  leaf.text = text;
  await port.request({
    action: "updateContent",
    payload: {
      contentId,
      content,
      contracts: detail.contracts,
      expectedRevision: detail.revision,
      expectedDocumentId: detail.documentId,
      expectedSourceId: detail.librarySourceId,
      expectedDatabaseName: "library",
      expectedGeneration: configuration.generation,
      count: text.length,
    },
  });
}

it.runIf(!!process.env.TAU_FULL_BUSINESS_PLAN_BENCHMARK)(
  "同一真实全库隔离现场测量冷重放规划，保留原事件和发件索引",
  async () => {
    const source = isolated(process.env.TAU_FULL_BUSINESS_PLAN_BENCHMARK ?? "");
    const before = await sha256(source);
    const directory = resolve(
      "../../output/replica-business/full-business-plan-benchmark",
      randomUUID()
    );
    mkdirSync(directory, { recursive: true });
    const file = join(directory, "main.db");
    await backup(source, file);
    const driver = new ReplicaDriver({}, file),
      { configuration, anchor } = binding(driver.db),
      audit = auditMainReplicationCatalog(readReplicationCatalog(driver.db));
    expect(audit.issues).toEqual([]);
    const retained = driver.db.prepare("SELECT id,payload FROM replica_events ORDER BY id").all(),
      outbox = driver.db.prepare("SELECT event_id FROM replica_outbox ORDER BY event_id").all();
    const started = performance.now();
    let store: ReplicaStore | undefined;
    try {
      store = await ReplicaStore.open(
        driver,
        { source: configuration.sourceId, epoch: configuration.epoch, actor: configuration.actor },
        audit.policies,
        undefined,
        undefined,
        desktopReplicaCodecs,
        {
          ...mainReplicaStoreOptions(audit.policies, { content: contentReplicaProjection }),
          initialization: "resume",
          eventWindow: false,
          resolvePreviousProfiles: async (database, profile) =>
            (await recoverMainReplicaProfilePath(database, anchor, profile, SCHEMA_REVISION))
              .previousProfiles,
          schemaHistory: async (database, profile) =>
            (await describeMainReplicaSchemaHistory(database, anchor, profile, SCHEMA_REVISION))
              ?.bytes,
        }
      );
      const profiler = process.env.TAU_FULL_BUSINESS_PLAN_PROFILE ? new Session() : undefined;
      profiler?.connect();
      if (profiler) {
        await profiler.post("Profiler.enable");
        await profiler.post("Profiler.start");
      }
      try {
        store.reconcile();
      } finally {
        if (profiler) {
          const { profile } = await profiler.post("Profiler.stop");
          writeFileSync(join(directory, "planning.cpuprofile"), JSON.stringify(profile));
          profiler.disconnect();
        }
      }
      const elapsedMs = performance.now() - started;
      expect(driver.db.prepare("SELECT id,payload FROM replica_events ORDER BY id").all()).toEqual(
        retained
      );
      expect(
        driver.db.prepare("SELECT event_id FROM replica_outbox ORDER BY event_id").all()
      ).toEqual(outbox);
      expect(driver.db.pragma("integrity_check", { simple: true })).toBe("ok");
      expect(driver.db.pragma("foreign_key_check")).toEqual([]);
      expect(await sha256(source)).toBe(before);
      const summary = {
        passed: true,
        source,
        sourceSha256: before,
        elapsedMs,
        maximumResidentSetBytes: process.resourceUsage().maxRSS * 1024,
        retainedEvents: retained.length,
        retainedOutbox: outbox.length,
        fullTwelveRoundAcceptance: false,
      };
      writeFileSync(join(directory, "summary.json"), JSON.stringify(summary, null, 2));
      console.info("TAU_FULL_BUSINESS_PLAN_BENCHMARK", JSON.stringify({ directory, ...summary }));
      if (process.env.TAU_FULL_BUSINESS_RESOURCE_BENCHMARK) {
        // 保留写前只读对账副本，热路径验证不覆盖冷重放证据。
        await driver.db.backup(join(directory, "cold.db"));
        const relay = await startLocalReplicaRelay({
          database: join(directory, "resource-relay.db"),
        });
        const provider = new LoopbackReplicaProvider(relay.url, relay.token);
        const files = new ReplicaResourceFiles(store, join(directory, "resource-hot"), provider);
        const input = join(directory, "new-resource.bin"),
          bytes = Buffer.from(`resource-hot-${randomUUID()}`);
        writeFileSync(input, bytes);
        try {
          const beginImport = performance.now();
          const reference = await files.importFile(input);
          const importMs = performance.now() - beginImport;
          const afterImport = driver.db
            .prepare("SELECT id,payload FROM replica_events ORDER BY id")
            .all();
          const beginTransfer = performance.now();
          expect(await files.transfer(reference)).toBe(true);
          const transferAndReceiptMs = performance.now() - beginTransfer;
          expect(readFileSync((await files.resolve(reference))!)).toEqual(bytes);
          expect(
            driver.db.prepare("SELECT id,payload FROM replica_events ORDER BY id").all()
          ).toEqual(afterImport);
          for (const row of retained) expect(afterImport).toContainEqual(row);
          const afterOutbox = driver.db
            .prepare("SELECT event_id FROM replica_outbox ORDER BY event_id")
            .all();
          for (const row of outbox) expect(afterOutbox).toContainEqual(row);
          expect(driver.db.pragma("integrity_check", { simple: true })).toBe("ok");
          expect(driver.db.pragma("foreign_key_check")).toEqual([]);
          expect(await sha256(source)).toBe(before);
          const beginTable = performance.now();
          const createdTable = store.write(db =>
            DataTableTable.create(
              new Proxy(db, {
                get(target, key) {
                  if (key === "prepare")
                    return (sql: string) => target.prepare(sql).safeIntegers(false);
                  const value: unknown = Reflect.get(target, key, target);
                  return typeof value === "function" ? value.bind(target) : value;
                },
              }),
              {
                columns: [{ id: "name", title: "文本", type: "text" }],
                rows: [{ id: "row", name: "新建表格热路径" }],
              }
            )
          );
          const createTableMs = performance.now() - beginTable;
          expect(
            driver.db
              .prepare("SELECT rows FROM data_tables WHERE id=?")
              .pluck()
              .get(createdTable.id)
          ).toContain("新建表格热路径");
          const hot = {
            passed: true,
            createTableMs,
            createdTableId: createdTable.id,
            reference,
            importMs,
            transferAndReceiptMs,
            maximumResidentSetBytes: process.resourceUsage().maxRSS * 1024,
            coldAuditDatabase: join(directory, "cold.db"),
            originalEventsRetained: retained.length,
            originalOutboxRetained: outbox.length,
            receiptAddsNoEvents: true,
            fullTwelveRoundAcceptance: false,
          };
          writeFileSync(join(directory, "resource-hot-summary.json"), JSON.stringify(hot, null, 2));
          console.info(
            "TAU_FULL_BUSINESS_RESOURCE_BENCHMARK",
            JSON.stringify({ directory, ...hot })
          );
        } finally {
          await relay.close();
        }
      }
    } finally {
      if (store) store.close();
      else driver.close();
    }
  },
  180000
);

it.runIf(!!process.env.TAU_FULL_BUSINESS_BODY_PREFLIGHT)(
  "全库故障现场的隔离副本可通过正文契约创建并编辑新卡片，保留原队列",
  async () => {
    const source = isolated(process.env.TAU_FULL_BUSINESS_BODY_PREFLIGHT!);
    const before = await sha256(source);
    const directory = resolve(
      "../../output/replica-business/full-business-body-preflight",
      randomUUID()
    );
    mkdirSync(directory, { recursive: true });
    const file = join(directory, "main.db");
    await backup(source, file);
    const db = new Database(file, { readonly: true, fileMustExist: true });
    const { configuration } = binding(db);
    const retained = db.prepare("SELECT id,payload FROM replica_events ORDER BY id").all();
    const outbox = db.prepare("SELECT event_id FROM replica_outbox ORDER BY event_id").all();
    const port = nativeResourcePort(directory, join(directory, "native.log"), {
      test: "database::capture::tests::native_capture_ports",
      environment: { TAU_NATIVE_CAPTURE_DB: file },
      marker: "TAU_NATIVE_CAPTURE_REPLY:",
    });
    try {
      const initial = "全库故障后新建正文",
        edited = initial + " 已编辑";
      const card = await port.request<{ contentId: number }>({
        action: "business",
        kind: "quickCard",
        request: await quickBody(initial),
      });
      const created = await port.request<{ detail: ContentDetailResponse }>({
        action: "readContent",
        id: card.contentId,
      });
      expect(JSON.stringify(created.detail.content)).toContain(initial);
      if (!created.detail.contracts) throw new Error("新正文没有返回契约");
      expect(Object.keys(created.detail.contracts)).not.toHaveLength(0);
      await editNativeBody(port, card.contentId, configuration, edited);
      const updated = await port.request<{ detail: ContentDetailResponse }>({
        action: "readContent",
        id: card.contentId,
      });
      expect(JSON.stringify(updated.detail.content)).toContain(edited);
      expect(db.prepare("SELECT id,payload FROM replica_events ORDER BY id").all()).toEqual(
        retained
      );
      expect(db.prepare("SELECT event_id FROM replica_outbox ORDER BY event_id").all()).toEqual(
        outbox
      );
      expect(
        db.prepare("SELECT count(*) FROM replica_capture_batches").pluck().get()
      ).toBeGreaterThan(0);
      expect(await sha256(source)).toBe(before);
      writeFileSync(
        join(directory, "summary.json"),
        JSON.stringify(
          {
            passed: true,
            source,
            originalUnchanged: true,
            oldEventsAndOutboxRetained: true,
            newContentId: card.contentId,
            fullTwelveRoundAcceptance: false,
          },
          null,
          2
        )
      );
    } finally {
      await port.close();
      db.close();
    }
  },
  180000
);

it.runIf(!!process.env.TAU_MOBILE_FULL_BUSINESS_RUN)(
  "既有真实全库配对在保留身份和原队列的情况下接纳新增正文、任务与日历，故障后旧事实零重发",
  async () => {
    const input = isolated(process.env.TAU_MOBILE_FULL_BUSINESS_RUN ?? "");
    const receipt = JSON.parse(
      readFileSync(join(input, "independent-completed-transfer-receipt.json"), "utf8")
    ) as {
      source: string;
      target: string;
      sourceSha256: string;
      targetSha256: string;
      independentDataIntegrityPassed: boolean;
      originalRunnerPassed: boolean;
    };
    expect(receipt.independentDataIntegrityPassed).toBe(true);
    const previous = JSON.parse(readFileSync(join(input, "summary.json"), "utf8")) as {
      relayInput: string;
    };
    const originals = [receipt.source, receipt.target, previous.relayInput].map(isolated);
    const originalHashes = await Promise.all(originals.map(sha256));
    expect(originalHashes.slice(0, 2)).toEqual([receipt.sourceSha256, receipt.targetSha256]);
    const directory = resolve("../../output/replica-business/mobile-full-business", randomUUID());
    mkdirSync(directory, { recursive: true });
    const file = join(directory, "main.db"),
      peerFile = join(directory, "desktop.db");
    await backup(originals[0], file);
    await backup(originals[1], peerFile);
    await backup(originals[2], join(directory, "relay.db"));
    const db = new Database(file);
    const nativeBinding = binding(db),
      configuration = nativeBinding.configuration;
    const audit = auditMainReplicationCatalog(readReplicationCatalog(db));
    expect(audit.issues).toEqual([]);
    const policies = audit.policies;
    const oldRows = Number(db.prepare("SELECT count(*) FROM replica_rows").pluck().get());
    expect(oldRows).toBeGreaterThan(600000);
    expect(db.prepare("SELECT count(*) FROM replica_capture_batches").pluck().get()).toBe(0);
    const oldCheckpoint = db.prepare("SELECT checkpoint FROM replica_state").pluck().get();
    const oldEvents = db.prepare("SELECT id,payload FROM replica_events ORDER BY id").all();
    const oldOutbox = db.prepare("SELECT event_id FROM replica_outbox ORDER BY event_id").all();
    expect(oldEvents.length).toBeGreaterThan(0);
    expect(oldOutbox.length).toBeGreaterThan(0);
    const resources = join(nativeResourceDirectory(directory, configuration.sourceId), "blobs");
    mkdirSync(resources, { recursive: true });
    for (const row of db
      .prepare("SELECT blob_id,file_path FROM resource_local_files")
      .iterate() as Iterable<{ blob_id: string; file_path: string }>) {
      if (!/^[a-f0-9]{64}$/.test(row.blob_id)) throw new Error("invalid resource identity");
      copyFileSync(
        isolated(row.file_path),
        join(resources, `${row.blob_id}.bin`),
        constants.COPYFILE_FICLONE
      );
    }
    const sessions = join(directory, "sessions", "library");
    mkdirSync(sessions, { recursive: true });
    for (const row of db.prepare("SELECT session_file FROM chat_session").iterate() as Iterable<{
      session_file: string;
    }>) {
      if (!/^[^/.][^/]*$/.test(row.session_file)) throw new Error("invalid session file name");
      copyFileSync(
        isolated(join(dirname(originals[0]), "sessions", "library", row.session_file)),
        join(sessions, row.session_file),
        constants.COPYFILE_FICLONE
      );
    }
    const report: Record<string, unknown> = {
      passed: false,
      directory,
      originals,
      originalHashes,
      oldRows,
      originalRunnerPassed: receipt.originalRunnerPassed,
      scope:
        "real full paired library; native Rust, Chrome Worker/WASM and desktop producers; not a phone",
      fullObjectiveComplete: false,
    };
    writeFileSync(
      join(directory, "independent-input-expectations.json"),
      JSON.stringify(
        {
          format: "full-business-input-expectations",
          version: 1,
          rounds: 12,
          recordedBeforeBusinessWrites: true,
          tasks: Array.from({ length: 12 }, (_, round) => ({
            title: `全库新增任务 ${round} 已改名`,
            priority: "low",
            tags: ["全库离线输入"],
          })),
          liveEvents: Array.from({ length: 12 }, (_, round) => round)
            .filter(round => round % 3 !== 0)
            .map(round => `全库新增日程 ${round}`),
          deletedEvents: [0, 3, 6, 9].flatMap(round => [
            `全库新增日程 ${round}`,
            `全库桌面日程 ${round}`,
          ]),
          documents: [3, 7, 11].map(round => ({
            initialText: `全库新增正文 ${round}`,
            text: `全库新增正文 ${round} 已编辑`,
          })),
        },
        null,
        2
      )
    );
    const started = performance.now();
    const activity = (phase: string, detail: Record<string, unknown> = {}) =>
      appendFileSync(
        join(directory, "activity.jsonl"),
        JSON.stringify({ phase, elapsedMs: performance.now() - started, ...detail }) + "\n"
      );
    let currentPhase = "initializing";
    const progress = (phase: string) => {
      currentPhase = phase;
      writeFileSync(
        join(directory, "progress.json"),
        JSON.stringify({ phase, elapsedMs: performance.now() - started })
      );
      activity(phase, { requestCount: requests.length });
    };
    const openNative = () =>
      nativeResourcePort(directory, join(directory, "native.log"), {
        test: "database::capture::tests::native_capture_ports",
        environment: { TAU_NATIVE_CAPTURE_DB: file },
        marker: "TAU_NATIVE_CAPTURE_REPLY:",
      });
    let port = openNative();
    let desktop: ReplicaStore | undefined, sync: AutomaticReplicaSync | undefined;
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    let server: Awaited<ReturnType<typeof preview>> | undefined;
    const relay = await startLocalReplicaRelay({ database: join(directory, "relay.db") });
    const originalObjects = new Set((relay.objects() as { name: string }[]).map(row => row.name));
    const requests: { method: string; path: string; status: number }[] = [];
    let offline = false;
    try {
      progress("opening-desktop");
      const driver = new ReplicaDriver({}, peerFile),
        peerBinding = binding(driver.db);
      expect(peerBinding.configuration.sourceId).toBe(configuration.sourceId);
      expect(peerBinding.configuration.epoch).toBe(configuration.epoch);
      expect(peerBinding.configuration.actor).not.toBe(configuration.actor);
      const openDesktop = (connection = new ReplicaDriver({}, peerFile)) =>
        ReplicaStore.open(
          connection,
          {
            source: configuration.sourceId,
            epoch: configuration.epoch,
            actor: peerBinding.configuration.actor,
          },
          policies,
          undefined,
          undefined,
          desktopReplicaCodecs,
          {
            ...mainReplicaStoreOptions(policies, { content: contentReplicaProjection }),
            initialization: "resume",
            resolvePreviousProfiles: async (database, profile) =>
              (
                await recoverMainReplicaProfilePath(
                  database,
                  peerBinding.anchor,
                  profile,
                  SCHEMA_REVISION
                )
              ).previousProfiles,
            schemaHistory: async (database, profile) =>
              (
                await describeMainReplicaSchemaHistory(
                  database,
                  peerBinding.anchor,
                  profile,
                  SCHEMA_REVISION
                )
              )?.bytes,
          }
        );
      desktop = await openDesktop(driver);
      expect(desktop.profile.hash).toBe(configuration.profileHash);
      let store = desktop;
      const managed = managedReplicaDatabase(store),
        site = join(directory, "site");
      await build({
        configFile: false,
        root: resolve("../mobile"),
        logLevel: "error",
        build: {
          outDir: site,
          rolldownOptions: { input: resolve("../mobile/validation/replication/business.html") },
        },
      });
      server = await preview({
        configFile: false,
        root: resolve("../mobile"),
        logLevel: "error",
        build: { outDir: site },
        plugins: [
          {
            name: "full-business-native-and-byte-transport",
            configurePreviewServer(current) {
              current.middlewares.use((request, response, next) => {
                if (
                  request.url !== "/replica-native" &&
                  !request.url?.startsWith("/objects") &&
                  !request.url?.startsWith("/changes")
                ) {
                  next();
                  return;
                }
                void (async () => {
                  const chunks: Buffer[] = [];
                  for await (const chunk of request) chunks.push(Buffer.from(chunk));
                  const body = Buffer.concat(chunks);
                  if (request.url === "/replica-native") {
                    const result = await port.request(JSON.parse(body.toString()));
                    response.setHeader("content-type", "application/json");
                    response.end(JSON.stringify({ result }));
                    return;
                  }
                  if (offline) {
                    response.writeHead(503);
                    response.end();
                    return;
                  }
                  const result = await fetch(relay.url + request.url, {
                    method: request.method,
                    headers: { authorization: `Bearer ${relay.token}` },
                    ...(request.method === "PUT" ? { body } : {}),
                  });
                  const received = {
                    method: request.method ?? "GET",
                    path: request.url ?? "",
                    status: result.status,
                  };
                  appendFileSync(
                    join(directory, "requests.jsonl"),
                    JSON.stringify({ at: Date.now(), phase: currentPhase, ...received }) + "\n"
                  );
                  requests.push(received);
                  response.writeHead(result.status, {
                    "content-type":
                      result.headers.get("content-type") ?? "application/octet-stream",
                  });
                  response.end(Buffer.from(await result.arrayBuffer()));
                })().catch(error => {
                  response.statusCode = 500;
                  response.end(
                    JSON.stringify({
                      error: error instanceof Error ? error.message : String(error),
                    })
                  );
                });
              });
            },
          },
        ],
        preview: { host: "127.0.0.1", port: 0 },
      });
      const address = server.httpServer?.address();
      if (!address || typeof address === "string") throw new Error("full business server absent");
      const url = `http://127.0.0.1:${address.port}`;
      const openDesktopSync = async (fresh = false) => {
        if (fresh || !sync)
          sync = new AutomaticReplicaSync(
            store,
            new LoopbackReplicaProvider(url, relay.token),
            SCHEMA_REVISION,
            600000,
            undefined,
            peerBinding.dataScope
          );
        await sync.start();
        return sync;
      };
      await openDesktopSync();
      browser = await chromium.launch({
        headless: true,
        channel: process.env.TAU_BROWSER_CHANNEL ?? "chrome",
      });
      const page = await browser.newPage(),
        errors: string[] = [];
      const navigation = await page.context().newCDPSession(page);
      await navigation.send("Page.enable");
      navigation.on("Page.frameScheduledNavigation", event => {
        if (event.frameId && event.url)
          activity("browser-scheduled-navigation", {
            reason: event.reason,
            path: new URL(event.url).pathname,
          });
      });
      page.on("pageerror", error => errors.push(error.message));
      page.on("console", message => {
        if (/^\[replica:[a-z-]+\] /.test(message.text()))
          appendFileSync(join(directory, "mobile-diagnostics.log"), message.text() + "\n");
      });
      page.on("crash", () => activity("browser-page-crashed"));
      page.on("close", () => activity("browser-page-closed"));
      page.on("framenavigated", frame => {
        if (frame === page.mainFrame()) {
          const url = new URL(frame.url());
          activity("browser-navigation", { path: url.pathname });
        }
      });
      browser.on("disconnected", () => activity("browser-disconnected"));
      const fixture: BusinessBrowserFixture = {
        scope: { database: "library", configuration },
        options: { policies, maxBatches: 31, profileAnchor: nativeBinding.anchor },
        relayToken: relay.token,
        transport: { schemaRevision: SCHEMA_REVISION, dataScope: nativeBinding.dataScope },
      };
      const openMobile = async () => {
        const response = await page.goto(`${url}/validation/replication/business.html`);
        expect(await response?.text()).toBe(
          readFileSync(join(site, "validation/replication/business.html"), "utf8")
        );
        await page.waitForFunction(() => Boolean(window.mobileBusiness));
        await page.evaluate(value => window.mobileBusiness.open(value), fixture);
      };
      progress("opening-mobile");
      await openMobile();
      const flush = async () => {
        activity("flush-mobile-first-start");
        await page.evaluate(() => window.mobileBusiness.flush());
        activity("flush-desktop-start");
        await sync?.flush();
        activity("flush-mobile-last-start");
        await page.evaluate(() => window.mobileBusiness.flush());
        activity("flush-complete");
      };
      await flush();
      expect(requests.filter(item => item.method === "PUT")).toEqual([]);
      report.initialColdPuts = 0;
      let actions = 0,
        faults = 0;
      const call = <T>(kind: string, request: Record<string, unknown>) => {
        actions++;
        return port.request<T>({ action: "business", kind, request });
      };
      const list = await call<Item>("directory", {
        entity: "todo-list",
        action: "create",
        requestId: "full-business-list",
        input: { title: "全库新增验收任务" },
      });
      const calendar = await call<Item>("directory", {
        entity: "calendar",
        action: "create",
        requestId: "full-business-calendar",
        input: { title: "全库新增验收日历" },
      });
      await flush();
      for (let round = 0; round < 12; round++) {
        progress(`mixed-round-${round}`);
        const title = `全库新增任务 ${round}`;
        const create = {
          action: "create",
          requestId: `full-business-task-${round}`,
          input: { title, listId: list.id, priority: "high" },
        };
        if (round % 4 === 0) {
          await port.request({ action: "fail" });
          await expect(call("todo", create)).rejects.toThrow("native capture fault");
          expect(db.prepare("SELECT 1 FROM todo_item WHERE title=?").get(title)).toBeUndefined();
          await port.request({ action: "resume" });
          faults++;
        }
        let item = await call<Item>("todo", create);
        await flush();
        await sync?.stop();
        const localId = Number(
          store.driver.db.prepare("SELECT id FROM todo_item WHERE title=?").pluck().get(title)
        );
        TodoItemTable.updateItem(managed, { id: localId, priority: "low", tags: ["全库离线输入"] });
        item = await port.request<Item>({ action: "business", kind: "readTodo", id: item.id });
        await call("todo", {
          action: "update",
          id: item.id,
          expectedRevision: item.revision,
          patch: { title: `${title} 已改名` },
        });
        const event = await call<Item>("calendar", {
          action: "create",
          requestId: `full-business-event-${round}`,
          input: {
            calendarId: calendar.id,
            title: `全库新增日程 ${round}`,
            start: "2026-12-01T10:00:00Z",
            end: "2026-12-01T11:00:00Z",
            allDay: false,
          },
        });
        if (round % 4 === 1) {
          offline = true;
          await expect(page.evaluate(() => window.mobileBusiness.flush())).rejects.toThrow(
            "REPLICA_HTTP_503"
          );
          expect(
            Number(db.prepare("SELECT count(*) FROM replica_capture_batches").pluck().get()) +
              Number(db.prepare("SELECT count(*) FROM replica_outbox").pluck().get())
          ).toBeGreaterThan(0);
          offline = false;
          faults++;
        }
        await openDesktopSync();
        if (round === 0) {
          await port.request({
            action: "unmanaged",
            sql: "CREATE TEMP TRIGGER fail_full_business_receive BEFORE UPDATE ON main.todo_item WHEN NEW.title LIKE '全库新增任务 %' AND NEW.priority='low' BEGIN SELECT RAISE(ABORT,'full business receive fault');END",
          });
          await expect(page.evaluate(() => window.mobileBusiness.flush())).rejects.toThrow(
            "Native apply refused"
          );
          expect(
            db
              .prepare("SELECT priority FROM todo_item WHERE title=?")
              .pluck()
              .get(`${title} 已改名`)
          ).toBe("high");
          await port.request({
            action: "unmanaged",
            sql: "DROP TRIGGER fail_full_business_receive",
          });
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
          faults++;
        }
        await flush();
        const actual = db
          .prepare("SELECT priority,tags FROM todo_item WHERE title=?")
          .get(`${title} 已改名`) as { priority: string; tags: string };
        expect(actual.priority).toBe("low");
        expect(JSON.parse(actual.tags)).toEqual(["全库离线输入"]);
        if (round % 3 === 0) {
          const row = store.driver.db
            .prepare(
              "SELECT id,calendar_id,detail_content_id,start_date,end_date,start_time,end_time,all_day FROM calendar_event WHERE title=?"
            )
            .get(`全库新增日程 ${round}`) as {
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
              title: `全库桌面日程 ${round}`,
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
              .prepare("SELECT 1 FROM calendar_event WHERE title=?")
              .get(`全库桌面日程 ${round}`)
          ).toBeUndefined();
        }
        if (round % 4 === 3) {
          const card = await call<{ contentId: number }>(
            "quickCard",
            await quickBody(`全库新增正文 ${round}`)
          );
          await flush();
          await editNativeBody(port, card.contentId, configuration, `全库新增正文 ${round} 已编辑`);
          actions++;
          await flush();
          await page.evaluate(() => window.mobileBusiness.close());
          await port.close();
          port = openNative();
          await openMobile();
          await flush();
        }
      }
      progress("verifying-retained-facts");
      await page.evaluate(() => window.mobileBusiness.close());
      await sync?.stop();
      const putsBeforeCold = requests.filter(item => item.method === "PUT").length;
      progress("final-cold-start");
      await port.close();
      port = openNative();
      store.close();
      store = desktop = await openDesktop();
      await openMobile();
      sync = await openDesktopSync(true);
      await flush();
      expect(requests.filter(item => item.method === "PUT").length).toBe(putsBeforeCold);
      expect(
        requests.filter(
          item =>
            item.method === "PUT" &&
            originalObjects.has(decodeURIComponent(item.path.slice("/objects/".length)))
        )
      ).toEqual([]);
      report.diagnostics = await page.evaluate(() => window.mobileBusiness.diagnostics());
      await page.evaluate(() => window.mobileBusiness.close());
      await sync?.stop();
      for (const [connection, original] of [
        [db, originals[0]],
        [store.driver.db, originals[1]],
      ] as const) {
        connection.prepare("ATTACH DATABASE ? AS original").run(original);
        try {
          expect(
            connection
              .prepare(
                "SELECT count(*) FROM original.replica_rows o LEFT JOIN main.replica_rows n USING(row_key) WHERE n.row_key IS NULL OR n.baseline IS NOT o.baseline OR n.materialized IS NOT o.materialized"
              )
              .pluck()
              .get()
          ).toBe(connection === db ? 0 : 0n);
          expect(
            connection
              .prepare(
                "SELECT count(*) FROM original.replica_events o LEFT JOIN main.replica_events n USING(id) WHERE n.id IS NULL OR n.payload IS NOT o.payload"
              )
              .pluck()
              .get()
          ).toBe(connection === db ? 0 : 0n);
          expect(connection.pragma("integrity_check", { simple: true })).toBe("ok");
          expect(connection.pragma("foreign_key_check")).toEqual([]);
        } finally {
          connection.exec("DETACH DATABASE original");
        }
      }
      expect(db.prepare("SELECT checkpoint FROM replica_state").pluck().get()).toEqual(
        oldCheckpoint
      );
      expect(
        db
          .prepare(
            "SELECT id,payload FROM replica_events WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id"
          )
          .all(JSON.stringify(oldEvents.map(row => (row as { id: string }).id)))
      ).toEqual(oldEvents);
      expect(
        db
          .prepare(
            "SELECT event_id FROM replica_outbox WHERE event_id IN (SELECT value FROM json_each(?)) ORDER BY event_id"
          )
          .all(JSON.stringify(oldOutbox.map(row => (row as { event_id: string }).event_id)))
      ).toEqual(oldOutbox);
      expect(db.prepare("SELECT count(*) FROM replica_capture_batches").pluck().get()).toBe(0);
      expect(errors).toEqual([]);
      expect(await Promise.all(originals.map(sha256))).toEqual(originalHashes);
      await db.backup(join(directory, "final-native.db"));
      await store.driver.db.backup(join(directory, "final-desktop.db"));
      Object.assign(report, {
        passed: true,
        actions,
        faults,
        rounds: 12,
        coldPuts: 0,
        oldObjectPuts: 0,
        oldFactsAndEventsKept: true,
        originalsUnchanged: true,
        independentAuditPending: true,
      });
      progress("behavior-passed-awaiting-independent-audit");
    } finally {
      Object.assign(report, {
        elapsedMs: performance.now() - started,
        nodePeakRssKiB: process.resourceUsage().maxRSS,
      });
      writeFileSync(join(directory, "summary.json"), JSON.stringify(report, null, 2));
      writeFileSync(join(directory, "requests.json"), JSON.stringify(requests, null, 2));
      writeFileSync(
        resolve("../../output/replica-business/mobile-full-business-latest.json"),
        JSON.stringify({ directory, passed: report.passed }, null, 2)
      );
      await sync?.stop();
      await browser?.close();
      await server?.close();
      await relay.close();
      try {
        await port.close();
      } finally {
        desktop?.close();
        db.close();
      }
    }
  },
  fullBusinessTimeoutMs
);

it.runIf(!!process.env.TAU_EPOCH3_REAL_MIX)(
  "升级真实大库双端保留旧队列，混合大字段、任务、日历及故障后冷重开零 PUT",
  async () => {
    const base = isolated(process.env.TAU_EPOCH3_REAL_MIX!);
    const directory = join(base, "mixed");
    mkdirSync(directory, { recursive: true });
    const files = [join(directory, "left.db"), join(directory, "right.db")];
    await backup(join(base, "cold360/upgraded.db"), files[0]!);
    await backup(join(base, "legacy630/upgraded.db"), files[1]!);
    const relay = await startLocalReplicaRelay({ database: join(base, "relay.db") });
    let fault: "503" | "lost" | undefined;
    const puts: string[] = [];
    class Provider extends LoopbackReplicaProvider {
      override async putImmutable(name: string, bytes: Uint8Array) {
        if (fault === "503") {
          fault = undefined;
          throw new Error("REPLICA_HTTP_503: injected before PUT");
        }
        await super.putImmutable(name, bytes);
        puts.push(name);
        if (fault === "lost") {
          fault = undefined;
          throw new Error("acknowledgement lost after PUT");
        }
      }
    }
    const provider = new Provider(relay.url, relay.token);
    let stores: ReplicaStore[] = [],
      syncs: AutomaticReplicaSync[] = [];
    const stage = (phase: string) =>
      writeFileSync(
        join(directory, "progress.json"),
        JSON.stringify({ phase, puts: puts.length, time: new Date().toISOString() })
      );
    const open = async () => {
      for (const file of files) {
        const driver = new ReplicaDriver({}, file),
          { configuration, anchor, dataScope } = binding(driver.db);
        const audit = auditMainReplicationCatalog(readReplicationCatalog(driver.db));
        expect(audit.issues).toEqual([]);
        const store = await ReplicaStore.open(
          driver,
          {
            source: configuration.sourceId,
            epoch: configuration.epoch,
            actor: configuration.actor,
          },
          audit.policies,
          undefined,
          undefined,
          desktopReplicaCodecs,
          {
            ...mainReplicaStoreOptions(audit.policies, { content: contentReplicaProjection }),
            initialization: "resume",
            resolvePreviousProfiles: async (db, profile) =>
              (await recoverMainReplicaProfilePath(db, anchor, profile, SCHEMA_REVISION))
                .previousProfiles,
            schemaHistory: async (db, profile) =>
              (await describeMainReplicaSchemaHistory(db, anchor, profile, SCHEMA_REVISION))?.bytes,
          }
        );
        stores.push(store);
        syncs.push(
          new AutomaticReplicaSync(store, provider, SCHEMA_REVISION, 600000, undefined, dataScope)
        );
      }
    };
    const close = async () => {
      for (const sync of syncs) await sync.stop();
      for (const store of stores) store.close();
      syncs = [];
      stores = [];
    };
    const flush = async () => {
      for (let round = 0; round < 3; round++) for (const sync of syncs) await sync.flush();
    };
    const marker = "epoch3-adversarial-" + randomUUID();
    const value = JSON.stringify({
      text: "\uFEFF" + "大".repeat(800000) + "\0",
      literal: { $tauField: "a".repeat(64) },
    });
    const expectedHash = createHash("sha256").update(value).digest("hex");
    const started = performance.now();
    try {
      stage("opening");
      await open();
      expect(stores[0]!.configuration.source).toBe(stores[1]!.configuration.source);
      expect(stores[0]!.configuration.epoch).toBe(stores[1]!.configuration.epoch);
      expect(stores[0]!.configuration.actor).not.toBe(stores[1]!.configuration.actor);
      stage("warm");
      for (const sync of syncs) await sync.start();
      await flush();
      const warmPuts = [...puts];
      writeFileSync(join(directory, "warm-puts.json"), JSON.stringify(warmPuts, null, 2));
      expect(
        warmPuts.filter(
          name =>
            name.includes("/checkpoint") || name.includes("/fields/") || name.includes("/events/")
        )
      ).toEqual([]);
      for (const sync of syncs) await sync.stop();
      stage("offline-mixed-input");
      stores[0]!.write(db => {
        db.prepare("INSERT INTO plugin_kv(plugin_id,key,value,update_time)VALUES(?,?,?,?)").run(
          marker,
          "large",
          value,
          1
        );
        const group = Number(
          db.prepare("SELECT id FROM todo_group ORDER BY id LIMIT 1").pluck().get()
        );
        TodoItemTable.createItem(ordinary(db), {
          title: marker + "-task",
          groupId: group,
          priority: "high",
        });
      });
      stores[1]!.write(db => {
        db.prepare("INSERT INTO plugin_kv(plugin_id,key,value,update_time)VALUES(?,?,?,?)").run(
          marker,
          "small",
          '"peer"',
          2
        );
        const calendar = CalendarTable.queryDirectoryItems(ordinary(db), {
          afterId: 0,
          limit: 256,
        }).find(item => item.writable);
        if (!calendar) throw new Error("隔离真实库缺少可写日历");
        const calendarId = calendar.id;
        CalendarEventTable.createEvent(
          ordinary(db),
          {
            calendarId,
            title: marker + "-event",
            detailContentId: 0,
            startDate: Date.UTC(2026, 11, 10),
            endDate: null,
            startTime: null,
            endTime: null,
            allDay: true,
            color: null,
          },
          false
        );
      });
      const prior = stores[0]!
        .frames()
        .map(frame => createHash("sha256").update(frame).digest("hex"));
      stores[0]!.driver.db.exec(
        "CREATE TEMP TABLE guard_parent(id INTEGER PRIMARY KEY);CREATE TEMP TABLE guard_child(id INTEGER REFERENCES guard_parent(id) DEFERRABLE INITIALLY DEFERRED)"
      );
      expect(() =>
        stores[0]!.write(db => {
          db.prepare("UPDATE plugin_kv SET value='rollback' WHERE plugin_id=? AND key='large'").run(
            marker
          );
          db.exec("INSERT INTO guard_child VALUES(42)");
        })
      ).toThrow("FOREIGN KEY");
      expect(
        stores[0]!.frames().map(frame => createHash("sha256").update(frame).digest("hex"))
      ).toEqual(prior);
      fault = "503";
      await expect(syncs[0]!.start()).rejects.toThrow("REPLICA_HTTP_503");
      await syncs[0]!.flush();
      fault = "lost";
      await expect(syncs[1]!.start()).rejects.toThrow("acknowledgement lost");
      stage("recovering");
      await flush();
      for (const store of stores) {
        const actual = store.driver.db
          .prepare("SELECT CAST(value AS BLOB) FROM plugin_kv WHERE plugin_id=? AND key='large'")
          .pluck()
          .get(marker) as Uint8Array;
        expect(createHash("sha256").update(actual).digest("hex")).toBe(expectedHash);
        expect(
          String(
            store.driver.db
              .prepare("SELECT count(*) FROM todo_item WHERE title=?")
              .pluck()
              .get(marker + "-task")
          )
        ).toBe("1");
        expect(
          String(
            store.driver.db
              .prepare("SELECT count(*) FROM calendar_event WHERE title=?")
              .pluck()
              .get(marker + "-event")
          )
        ).toBe("1");
        expect(store.driver.db.pragma("foreign_key_check")).toEqual([]);
      }
      stage("cold-reopen");
      await close();
      const beforeCold = puts.length;
      await open();
      for (const sync of syncs) await sync.start();
      await flush();
      expect(puts.slice(beforeCold)).toEqual([]);
      await close();
      const report = {
        passed: true,
        directory,
        source: files[0],
        target: files[1],
        marker,
        valueBytes: Buffer.byteLength(value),
        expectedHash,
        faults: [
          "503 at transport boundary",
          "lost PUT acknowledgement",
          "deferred foreign key COMMIT rollback",
        ],
        coldPuts: puts.length - beforeCold,
        warmPuts,
        totalPuts: puts.length,
        seconds: (performance.now() - started) / 1000,
        peakRssKiB: process.resourceUsage().maxRSS,
      };
      writeFileSync(join(directory, "summary.json"), JSON.stringify(report, null, 2));
      stage("complete");
    } finally {
      await close();
      await relay.close();
    }
  },
  900000
);

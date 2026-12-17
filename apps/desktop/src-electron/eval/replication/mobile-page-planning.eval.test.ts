// @vitest-environment node
import { it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, statSync, statfsSync, writeFileSync, rmSync } from "node:fs";
import { resolve, join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "vite";
import { chromium } from "@playwright/test";
import { ReplicaStore } from "@tau/database-replication/store";
import { mainReplicaProtocolOptions } from "@tau/database-replication/main/storage";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import type { TablePolicy } from "@tau/db-schema/replication";
import replicaSql from "@tau/db-schema/schema/main-replica.sql?raw";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { buildFactBaseline, factRules, identity, mixedOpening } from "./mobile-fact-baseline";
import { encodeReplicaEvent, sqlValue } from "@tau/db-schema/replication";
import { ReplicaIdentities } from "@tau/database-replication/reference-storage";
import { nativeResourcePort, prepareNativeResourceExecutable } from "./native-resource-port";
import {
  mountStorage,
  installStorageProtocol,
  workerRestriction,
} from "./native-storage-validation";
import type { createMobileReplicaWorker } from "../../../../mobile/src/services/replica-worker/endpoint";
import type { PlanningUsage } from "../../../../mobile/validation/replication/planning-meter";
import type { ReplicaInvoke } from "../../../../mobile/src/services/replica-capture";

type Mobile = Awaited<ReturnType<typeof createMobileReplicaWorker>>;
declare global {
  interface Window {
    pageProbe: { open: typeof createMobileReplicaWorker; mobile: Mobile };
    pageProbeNative: ReplicaInvoke;
  }
}
async function local(driver: ReplicaDriver) {
  const schema =
    replicaSql +
    ";INSERT INTO library_identity VALUES(1,'library','base',NULL,1);INSERT INTO schema_meta VALUES('local_generation','generation',1);CREATE TABLE facts(id INTEGER PRIMARY KEY AUTOINCREMENT, value TEXT NOT NULL, score INTEGER NOT NULL);CREATE TABLE padding(id INTEGER PRIMARY KEY, content BLOB NOT NULL)";
  driver.db.exec(schema + ";INSERT INTO facts VALUES(1,'before',0)");
  const policies: Record<string, TablePolicy> = Object.fromEntries(
    readReplicationCatalog(driver.db).map(t => [
      t.name,
      t.name === "facts" ? {} : { scope: "local" },
    ])
  );
  const config = { source: "library", actor: "mobile", epoch: "pages" };
  const store = await ReplicaStore.open(
    driver,
    config,
    policies,
    undefined,
    undefined,
    {},
    mainReplicaProtocolOptions()
  );
  const configuration = {
    sourceId: "library",
    actor: "mobile",
    epoch: "pages",
    generation: "generation",
    profileHash: store.profile.hash,
    tables: ["facts"],
  };
  const peerDriver = new ReplicaDriver();
  peerDriver.db.exec(schema);
  const peer = await ReplicaStore.open(
    peerDriver,
    { ...config, actor: "remote" },
    policies,
    store.checkpoint(),
    undefined,
    {},
    mainReplicaProtocolOptions()
  );
  return { store, policies, configuration, peer };
}
async function facts(driver: ReplicaDriver, mib: number) {
  const store = await buildFactBaseline(driver, mib);
  const policies = factRules(driver);
  const configuration = {
    sourceId: identity.source,
    actor: identity.actor,
    epoch: identity.epoch,
    generation: "generation",
    profileHash: store.profile.hash,
    tables: store.profile.tables.map(t => t.name),
  };
  for (const table of ["notes", "versions"]) {
    const n = mib * 8;
    expect(
      driver.db.prepare(`SELECT count(*),sum(octet_length(body)) FROM ${table}`).raw().get()
    ).toEqual([BigInt(n), BigInt(n * (table === "notes" ? 8192 : 122880))]);
    expect(
      driver.db
        .prepare(
          "SELECT count(*) FROM replica_identity i JOIN replica_rows r USING(id) WHERE i.table_name=? AND i.local_key IS NOT NULL AND r.baseline IS NOT NULL"
        )
        .pluck()
        .get(table)
    ).toBe(BigInt(n));
  }
  return { store, policies, configuration, peer: undefined };
}

async function runBenchmark(factMiB?: number) {
  const dir = resolve(
    "../../output/replica-business",
    factMiB ? "fact-pages" : "pages",
    randomUUID()
  );
  mkdirSync(dir, { recursive: true });
  const disk = statfsSync(dir);
  if (disk.bavail * disk.bsize < 10 * 1024 ** 3) throw new Error("隔离评测可用空间不足");
  const path = join(dir, "main.db");
  const auditRows = process.env.TAU_FACT_AUDIT_ROWS
    ? Number(process.env.TAU_FACT_AUDIT_ROWS)
    : undefined;
  if (
    auditRows !== undefined &&
    (!Number.isSafeInteger(auditRows) || auditRows < 1 || auditRows > 1000)
  )
    throw new Error("TAU_FACT_AUDIT_ROWS 应为 1 到 1000 的整数");
  const prefetch = Boolean(factMiB && process.env.TAU_FACT_PREFETCH === "1");
  const log = join(dir, "native.log");
  const executable = process.env.TAU_PAGE_FIXTURE ?? prepareNativeResourceExecutable(log);
  let businessDay = "2026-12-17";
  const backgroundLimit = process.env.TAU_MOBILE_BACKGROUND_LIMIT === "1";
  const resumedDuring = backgroundLimit ? "interrupted" : "resume";
  const server = await createServer({
    root: resolve("../mobile"),
    configFile: false,
    cacheDir: join(dir, "vite"),
    logLevel: "error",
    resolve: { alias: { "@": resolve("../mobile/src") } },
    server: {
      host: "127.0.0.1",
      port: 0,
      watch: null,
      hmr: false,
      fs: { allow: [resolve("../..")] },
    },
    optimizeDeps: {
      entries: [resolve("../mobile/src/services/replica-worker/endpoint.ts")],
      exclude: ["@sqlite.org/sqlite-wasm"],
    },
    plugins: [
      {
        name: "replica-meter",
        transform(code, id) {
          if (mixedOpening && id.includes("/replica-worker/runtime.worker.ts")) {
            if (!code.includes("content: mobileContentReplicaProjection"))
              throw new Error("缺少业务时钟入口");
            code = code.replace(
              "content: mobileContentReplicaProjection",
              `taskDay: () => "${businessDay}", content: mobileContentReplicaProjection`
            );
          }
          if (id.includes("/replica-worker/runtime.worker.ts"))
            return (
              `${workerRestriction()}\nimport {installPlanningMeter} from "/validation/replication/planning-meter.ts";installPlanningMeter(${prefetch}, ${auditRows});\n` +
              code
            );
        },
        configureServer(vite) {
          mountStorage(vite, () => port);
          vite.middlewares.use("/probe.html", (_, res) => {
            res.setHeader("content-type", "text/html");
            res.end(
              `<!doctype html><script type="module">import { createMobileReplicaWorker } from "/src/services/replica-worker/endpoint.ts";window.pageProbe={open:createMobileReplicaWorker}</script>`
            );
          });
        },
      },
    ],
  });
  console.info("run directory", dir);
  const driver = new ReplicaDriver({}, path);
  const { store, policies, configuration, peer } = await (
    factMiB ? facts(driver, factMiB) : local(driver)
  ).catch(async error => {
    driver.close();
    await server.close();
    rmSync(path, { force: true });
    throw error;
  });
  const receiptTest = !!factMiB && process.env.TAU_FACT_RECEIPT === "1";
  const captureFirst = receiptTest && process.env.TAU_FACT_CAPTURE_FIRST === "1";
  const startPort = () =>
    nativeResourcePort(dir, log, {
      executable,
      test: "database::capture::tests::native_capture_ports",
      environment: { TAU_NATIVE_CAPTURE_DB: path, TAU_FACT_PAGE_BENCH: factMiB ? "1" : "0" },
      marker: "TAU_NATIVE_CAPTURE_REPLY:",
    });
  let port = startPort();
  const persistent = process.env.TAU_FACT_PERSISTENT === "1";
  const options = {
    headless: true,
    channel: process.env.TAU_BROWSER_CHANNEL ?? "chrome",
  };
  const context = persistent
    ? await chromium.launchPersistentContext(join(dir, "chrome"), options)
    : await (await chromium.launch(options)).newContext();
  const browser = context.browser();
  if (!browser) throw new Error("browser unavailable");
  const report: unknown[] = [];
  try {
    if (!factMiB)
      driver.db
        .prepare(
          "INSERT INTO replica_capture_state VALUES('main',?,(SELECT schema_version FROM pragma_schema_version))"
        )
        .run(JSON.stringify(configuration));
    await server.listen();
    const page = await context.newPage();
    await installStorageProtocol(page);
    let nativeLeases = 0;
    const trace: unknown[] = [];
    let invokes = 0,
      jsonBytes = 0;
    page.on("console", message => {
      const event = message.text().match(/^\[replica:\w+\] (\{.*\})$/);
      if (event) trace.push(JSON.parse(event[1]));
      if (message.text().startsWith("[bench]"))
        appendFileSync(join(dir, "failure.log"), message.text() + "\n");
    });
    page.on("pageerror", error => console.error(error));
    const cdp = await browser.newBrowserCDPSession();
    let header = 0,
      headerCalls = 0,
      race = false,
      races = 0;
    const receipts: { status: string; bytes: number; ms: number; partial: boolean }[] = [];
    let sealed: string | undefined;
    let notifySave: (() => void) | undefined;
    const writeTimes: number[] = [];
    const write = async () => {
      const started = performance.now();
      await port.request({
        action: "write",
        sql: factMiB
          ? "UPDATE notes SET score=score+1 WHERE id=1"
          : "UPDATE facts SET score=score+1 WHERE id=1",
      });
      writeTimes.push(performance.now() - started);
    };
    await page.exposeFunction(
      "pageProbeNative",
      async (command: string, { payload }: { payload: Record<string, unknown> }) => {
        const actions: Record<string, string> = {
          replica_storage: "storage",
          replica_snapshot_open: "snapshotOpen",
          replica_snapshot_receipt: "snapshotReceipt",
          replica_snapshot_read: "snapshotRead",
          replica_snapshot_release: "snapshotRelease",
          replica_endpoint: "endpoint",
          replica_changeset_transfer: "bootstrapStream",
          replica_capture_tail: "tail",
          replica_capture_registration: "registration",
          replica_capture_observe: "observe",
          replica_capture_commit: "convert",
        };
        const action = actions[command];
        if (!action) throw new Error(command);
        if (
          race &&
          action === "endpoint" &&
          (payload.request as { command: string }).command === "commit"
        ) {
          race = false;
          races++;
          if (factMiB)
            await port.request({
              action: "write",
              sql: "UPDATE notes SET title='local',score=score+1 WHERE id=1",
            });
          else await write();
        }
        if (action === "snapshotRead") {
          headerCalls++;
          header += Number(payload.length);
        }
        const start = performance.now();
        const value = await port.request(
          action === "registration" || action === "observe"
            ? { action, scope: payload }
            : action === "tail"
              ? { action, request: payload }
              : action === "convert"
                ? { action, ...payload }
                : { action, payload }
        );
        invokes++;
        jsonBytes += Buffer.byteLength(JSON.stringify([command, payload, value]));
        if (action === "storage" && payload.command === "open") nativeLeases++;
        if (action === "snapshotOpen") expect(value).toMatchObject({ status: "pages" });
        if (action === "snapshotReceipt") {
          const { status, bytes } = value as { status: string; bytes: number };
          receipts.push({
            status,
            bytes,
            ms: performance.now() - start,
            partial: payload.partial === true,
          });
          if (status === "saved" && !payload.partial) {
            sealed = String(payload.expected);
            notifySave?.();
          }
        }
        return value;
      }
    );
    const url = server.resolvedUrls?.local[0];
    if (!url) throw new Error("server absent");
    await page.goto(url + "probe.html");
    const maxBatches = process.env.TAU_FACT_BATCH ? Number(process.env.TAU_FACT_BATCH) : undefined;
    const warmWal = factMiB !== undefined && process.env.TAU_FACT_WAL === "1";
    const open = () =>
      page.evaluate(
        async ({ configuration, policies, maxBatches }) => {
          window.pageProbe.mobile = await window.pageProbe.open(
            { database: "library", configuration },
            { policies, maxBatches },
            () => undefined,
            window.pageProbeNative
          );
        },
        { configuration, policies, maxBatches }
      );
    const reconcile = () => page.evaluate(() => window.pageProbe.mobile.endpoint.reconcile());
    let base = 0;
    for (const mib of factMiB ? [factMiB] : [100, 1024, 5120]) {
      if (!factMiB) {
        const add = driver.db.prepare("INSERT INTO padding(content) VALUES(zeroblob(1048576))");
        while (base < mib) {
          driver.db.transaction(() => {
            for (let i = 0; i < 16 && base < mib; i++, base++) add.run();
          })();
        }
      }
      driver.db.pragma("wal_checkpoint(TRUNCATE)");
      // 对照组只改变本机元数据时间，让首轮读事务能获取 WAL 历史位置。
      if (warmWal)
        driver.db.exec(
          "UPDATE schema_meta SET updated_at=updated_at+1 WHERE key='local_generation'"
        );
      const fileBytes = statSync(path).size;
      const pageSize = Number(driver.db.pragma("page_size", { simple: true }));
      const empty = {
        original: 0,
        writes: 0,
        bridgeMs: 0,
        calls: 0,
        staleReads: 0,
        pageCalls: 0,
        usedPageBytes: 0,
        unusedPageBytes: 0,
        pendingPageBytes: 0,
        leases: 0,
        scatterCalls: 0,
        proofCalls: 0,
      };
      let previous = empty;
      const heartbeatSetup = () =>
        page.evaluate(() => {
          let last = performance.now(),
            gap = 0,
            above50 = 0;
          const tick = () => {
            const now = performance.now();
            gap = Math.max(gap, now - last);
            if (now - last > 50) above50++;
            last = now;
          };
          const timer = setInterval(tick, 16);
          Reflect.set(window, "probeGap", (stop: boolean) => {
            tick();
            if (stop) clearInterval(timer);
            const value = { gap, above50 };
            gap = 0;
            above50 = 0;
            return value;
          });
        });
      await heartbeatSetup();
      const measure = async (phase: string, work: () => Promise<unknown>) => {
        header = 0;
        headerCalls = 0;
        const processes = await cdp.send("SystemInfo.getProcessInfo");
        const pids = processes.processInfo
          .filter(info => info.type === "renderer")
          .map(info => info.id);
        const pid = port.pid;
        if (!pid) throw new Error("native pid unavailable");
        const sample = async () => {
          const { stdout } = await promisify(execFile)("ps", [
            "-o",
            "pid=,rss=",
            "-p",
            [...pids, pid].join(","),
          ]);
          let renderer = 0,
            native = 0;
          for (const line of stdout.trim().split("\n")) {
            const [processId, kib] = line.trim().split(/\s+/).map(Number);
            if (processId === pid) native = kib;
            else renderer += kib;
          }
          return { renderer, native };
        };
        const initial = await sample();
        let rendererKiB = initial.renderer,
          nativeKiB = initial.native;
        const collect = async () => {
          const { renderer, native } = await sample();
          rendererKiB = Math.max(rendererKiB, renderer);
          nativeKiB = Math.max(nativeKiB, native);
        };
        await page.evaluate(() => Reflect.get(window, "probeGap")(false));
        console.info("phase", mib, phase, Date.now());
        const sampling: Promise<void>[] = [];
        const memory = setInterval(() => sampling.push(collect()), 200);
        const started = performance.now();
        const waits: number[] = [];
        let wait = 0,
          probes = 0;
        const probe = setInterval(() => {
          const start = performance.now();
          driver.db.exec("BEGIN IMMEDIATE;ROLLBACK");
          probes++;
          waits.push(performance.now() - start);
          wait = Math.max(wait, waits[waits.length - 1]);
        }, 20);
        let failure: unknown;
        try {
          await work();
        } catch (error) {
          failure = error;
        } finally {
          clearInterval(probe);
          clearInterval(memory);
        }
        const ms = performance.now() - started;
        const heartbeat: { gap: number; above50: number } = await page.evaluate(() =>
          Reflect.get(window, "probeGap")(false)
        );
        const worker = page.workers().find(w => w.url().includes("runtime.worker"));
        if (!worker) throw failure ?? new Error("worker absent");
        const usage: PlanningUsage = await worker.evaluate(
          () => Reflect.get(globalThis, "readUsage")() as PlanningUsage
        );
        await Promise.all(sampling);
        await collect();
        waits.sort((a, b) => a - b);
        const diagnostics = await page.evaluate(() => window.pageProbe.mobile.diagnostics());
        const original = header + usage.original - previous.original;
        const pageCalls = usage.pageCalls - previous.pageCalls;
        const row = {
          invokes,
          jsonBytes,
          trace: trace.splice(0),
          persistent,
          receipts: receipts.splice(0),
          writeTimes: writeTimes.splice(0),
          storage: await page.evaluate(() => navigator.storage.estimate()),
          failure: failure ? String(failure) : undefined,
          mib,
          phase,
          maxBatches,
          warmWal,
          prefetch,
          auditRows,
          counts: usage.counts,
          checks: usage.checks,
          fileBytes,
          ms,
          original,
          sourcePageReads: original / pageSize,
          usedPageBytes: usage.usedPageBytes - previous.usedPageBytes,
          unusedPageBytes: usage.unusedPageBytes - previous.unusedPageBytes,
          pendingPageBytes: usage.pendingPageBytes,
          leases: usage.leases - previous.leases,
          sourceCalls: headerCalls + pageCalls,
          scatterCalls: usage.scatterCalls - previous.scatterCalls,
          proofCalls: usage.proofCalls - previous.proofCalls,
          temporaryCalls: usage.calls - previous.calls - pageCalls,
          staleReads: usage.staleReads - previous.staleReads,
          writes: usage.writes - previous.writes,
          calls: usage.calls - previous.calls,
          peak: usage.peak,
          rendererKiB,
          nativeKiB,
          rendererStart: initial.renderer,
          workerGap: usage.workerGap,
          ...heartbeat,
          scans: usage.scans,
          currentRows: usage.currentRows,
          bridgeMs: usage.bridgeMs - previous.bridgeMs,
          wasmBytes: usage.wasmBytes,
          sqlitePeak: usage.sqlitePeak,
          diagnostics,
          wait95: waits[Math.floor(waits.length * 0.95)] ?? 0,
          probes,
          wait,
          wal: statSync(path + "-wal").size,
        };
        invokes = jsonBytes = 0;
        const incoming = previous.pendingPageBytes + original;
        previous = usage;
        report.push(row);
        console.info(dir, row);
        writeFileSync(join(dir, "usage.json"), JSON.stringify(report, null, 2));
        if (failure) throw failure;
        expect(row.usedPageBytes + row.unusedPageBytes + row.pendingPageBytes, phase).toBe(
          incoming
        );
        expect(row.peak).toBeLessThan(fileBytes);
        if (mixedOpening && factMiB) {
          const audited = usage.scans.reduce((total, scan) => total + scan.rows, usage.currentRows);
          if (phase === "full") expect(audited).toBe(mib * 16 + 24001);
          else if (phase === resumedDuring) {
            expect(row.receipts.some(item => item.partial && item.status === "hit")).toBe(true);
            expect(audited).toBeLessThan(mib * 16 + 24001);
          } else expect(audited, phase).toBe(0);
          if (
            [
              "reopen",
              "next-day",
              "startup-writes",
              "kill-after-commit",
              "before-network",
            ].includes(phase)
          )
            expect(
              row.receipts.some(item => !item.partial && item.status === "hit"),
              phase
            ).toBe(true);
          return;
        }
        if (!factMiB) expect(row.original).toBeLessThan(fileBytes);
        else {
          const visited = usage.scans.reduce((total, scan) => total + scan.rows, usage.currentRows);
          const initialAudit = captureFirst ? "first-capture" : "first-reconcile";
          expect(visited).toBe(phase === initialAudit ? mib * 16 : 0);
          if (phase === initialAudit) {
            expect(row.original).toBeGreaterThanOrEqual(mib * 1024 ** 2);
            expect(pageCalls).toBeGreaterThan(0);
            // 固定交错布局同时限制读取放大和调用次数，防止用大块浪费换取少量调用。
            if (!captureFirst && !prefetch && !maxBatches && !auditRows && pageSize === 4096) {
              expect(row.original, phase).toBeLessThanOrEqual(mib * 1.5 * 1024 ** 2);
              expect(row.sourceCalls, phase).toBeLessThanOrEqual(mib * 15);
            }
          } else if (!prefetch && !maxBatches) {
            // 每轮为库头、目标和索引路径预留 16 个 256 KiB 页组，另计散读和水位复核。
            const rounds =
              phase === "offline" || phase === "race" || phase === "reopen-pending" ? 2 : 1;
            expect(row.sourcePageReads, phase).toBeLessThanOrEqual(
              (rounds * 4 * 1024 ** 2) / pageSize
            );
            expect(row.sourceCalls, phase).toBeLessThanOrEqual(rounds * 64);
          }
          if (phase.startsWith("reopen"))
            expect(row.receipts).toContainEqual(expect.objectContaining({ status: "hit" }));
          if (phase === "tampered")
            expect(row.receipts).toContainEqual(
              expect.objectContaining({ status: "miss", bytes: expect.any(Number) })
            );
        }
        expect(
          driver.db.prepare("SELECT id FROM replica_capture_batches LIMIT 1").get()
        ).toBeUndefined();
      };
      const restart = async () => {
        // 销毁页面和原生进程，不调用关闭钩子；独立写等待探针连接只留作核对。
        await page.reload();
        await port.crash();
        port = startPort();
        await port.request({ action: "snapshotInventory" });
        previous = empty;
        sealed = undefined;
        await heartbeatSetup();
      };
      const verifyRestart = async (suffix: string) => {
        const { token } = await port.request<{ token: string }>({
          action: "endpoint",
          payload: { scope: { database: "library", configuration }, request: { command: "stamp" } },
        });
        await measure("seal" + suffix, async () => {
          await page.evaluate(
            changed => window.pageProbe.mobile.flushPageReceipt(changed ? "suspend" : "idle"),
            Boolean(suffix)
          );
          if (sealed === token) return;
          await new Promise<void>((resolve, reject) => {
            const timeout = setTimeout(() => reject(new Error("未收到当前水位的核验回执")), 60000);
            notifySave = () => {
              if (sealed !== token) return;
              clearTimeout(timeout);
              notifySave = undefined;
              resolve();
            };
          });
        });
        await restart();
        await measure("reopen" + suffix, open);
        await measure("verified-reconcile" + suffix, reconcile);
      };
      await measure("cold", open);
      if (mixedOpening && factMiB) {
        await measure("full", reconcile);
        await verifyRestart("");
        businessDay = "2026-12-18";
        server.moduleGraph.invalidateAll();
        await restart();
        await measure("next-day", open);
        await measure("next-day-reconcile", reconcile);
        await restart();
        for (let n = 1; n <= 12; n++)
          await port.request({
            action: "write",
            sql: `
            UPDATE plugin_kv SET value='${n}',update_time=${n + 1} WHERE key='1';
            UPDATE walk_visits SET seen_count=seen_count+1 WHERE entity_id=1;
            UPDATE chat_session SET message_count=message_count+1 WHERE id='bench';
          `,
          });
        await port.request({ action: "snapshotEvidenceFlushed" });
        await measure("startup-writes", open);
        await measure("startup-reconcile", reconcile);
        await restart();
        await measure("kill-after-commit", open);
        await measure("kill-reconcile", reconcile);
        expect(driver.db.prepare("SELECT message_count FROM chat_session").pluck().get()).toBe(12n);
        expect(
          driver.db.prepare("SELECT seen_count FROM walk_visits WHERE entity_id=1").pluck().get()
        ).toBe(13n);
        expect(driver.db.prepare("SELECT value FROM plugin_kv WHERE key='1'").pluck().get()).toBe(
          "12"
        );
        expect(driver.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
        await restart();
        rmSync(join(dir, "replica-verification"), { recursive: true, force: true });
        await measure("missing", open);
        const interrupted = await page.evaluate(
          limited =>
            new Promise<{ rows: number; elapsedMs: number }>((resolve, reject) => {
              let rows = 0;
              const start = performance.now();
              const interrupt = () => resolve({ rows, elapsedMs: performance.now() - start });
              if (limited) setTimeout(interrupt, 60000);
              Promise.resolve(
                window.pageProbe.mobile.endpoint.reconcile(progress => {
                  if (progress.stage !== "verifying-facts") return;
                  rows = progress.completed ?? 0;
                  if (!limited && rows >= 18000) interrupt();
                })
              ).then(() => reject(new Error("故障注入前已完成核验，请增加页桥延迟")), reject);
            }),
          backgroundLimit
        );
        console.info("interrupt at", interrupted);
        await restart();
        if (backgroundLimit) {
          await write();
          await port.request({ action: "snapshotEvidenceFlushed" });
        }
        await measure("interrupted", open);
        await measure("resume", reconcile);
        expect(driver.db.prepare("SELECT 1 FROM replica_capture_batches").get()).toBeUndefined();
        expect(driver.db.prepare("SELECT count(*) FROM replica_events").pluck().get()).toBe(
          backgroundLimit ? 13n : 12n
        );
        expect(driver.db.prepare("SELECT score FROM notes WHERE id=1").pluck().get()).toBe(
          backgroundLimit ? 1n : 0n
        );
        if (!backgroundLimit && process.env.TAU_MOBILE_OPEN_RACES === "1") {
          await restart();
          rmSync(join(dir, "replica-verification"), { recursive: true, force: true });
          driver.db.exec(
            "UPDATE schema_meta SET updated_at=updated_at+1 WHERE key='local_generation'"
          );
          await open();
          const started = performance.now();
          const entering = page.waitForEvent(
            "console",
            message => message.text() === "[bench] audit-race"
          );
          const audit = page.evaluate(async () => {
            let announced = false;
            try {
              await window.pageProbe.mobile.endpoint.reconcile(progress => {
                if (!announced && progress.stage === "verifying-facts" && progress.completed) {
                  announced = true;
                  console.info("[bench] audit-race");
                }
              });
            } catch (error) {
              if (!String(error).includes("REPLICA_CAPTURE_PENDING")) throw error;
            }
          });
          await Promise.race([
            entering,
            audit.then(() => {
              throw new Error("未进入核验竞争窗口");
            }),
          ]);
          for (let i = 1; i <= 64; i++) {
            await port.request({
              action: "write",
              sql: `
              UPDATE notes SET body=body||'#${i}',score=score+1 WHERE id=${i};
              UPDATE plugin_kv SET value='${i + 12}',update_time=${i + 13} WHERE key='1';
              UPDATE chat_session SET message_count=message_count+1,session_file='' WHERE id='bench';
              UPDATE walk_visits SET seen_count=seen_count+1 WHERE entity_id=1;
              DELETE FROM attachments WHERE id=${i};
              INSERT INTO attachments(note_id,address) VALUES(${i},'tau-resource:'||printf('%064x',${i + 8000}));
            `,
            });
          }
          await audit;
          await reconcile();
          expect(
            driver.db
              .prepare("SELECT count(*) FROM notes WHERE id<=64 AND body LIKE '%#'||id AND score=1")
              .pluck()
              .get()
          ).toBe(64n);
          expect(driver.db.prepare("SELECT value FROM plugin_kv WHERE key='1'").pluck().get()).toBe(
            "76"
          );
          expect(
            driver.db.prepare("SELECT message_count,session_file FROM chat_session").get()
          ).toEqual({ message_count: 76n, session_file: "bench.jsonl" });
          expect(
            driver.db.prepare("SELECT seen_count FROM walk_visits WHERE entity_id=1").pluck().get()
          ).toBe(77n);
          expect(
            driver.db.prepare("SELECT count(*) FROM attachments WHERE id<=64").pluck().get()
          ).toBe(0n);
          expect(
            driver.db.prepare("SELECT count(*) FROM attachments WHERE id>8000").pluck().get()
          ).toBe(64n);
          expect(driver.db.pragma("foreign_key_check")).toEqual([]);
          expect(driver.db.prepare("SELECT 1 FROM replica_capture_batches").get()).toBeUndefined();
          expect(
            driver.db
              .prepare("SELECT count(*),max(sequence),count(DISTINCT sequence) FROM replica_events")
              .raw()
              .get()
          ).toEqual([76n, 76n, 76n]);
          console.info("audit-race", {
            ms: performance.now() - started,
            diagnostics: await page.evaluate(() => window.pageProbe.mobile.diagnostics()),
          });
          await page.evaluate(() => window.pageProbe.mobile.flushPageReceipt("suspend"));
          await restart();
          await write();
          await port.request({ action: "snapshotEvidenceFlushed" });
          await open();
          // 排空成功后网络未启动，直接强杀，重开仍须恢复事实并完成协调。
          await restart();
          receipts.length = 0;
          await measure("before-network", open);
          await measure("before-network-reconcile", reconcile);
          expect(driver.db.prepare("SELECT score FROM notes WHERE id=1").pluck().get()).toBe(2n);
        }
        await page.evaluate(() => window.pageProbe.mobile.close());
        return;
      }
      if (factMiB) {
        if (captureFirst) {
          // 小米在首轮收件协调完成前退出，重开须复用事实证明并保留协调义务。
          await write();
          await measure("first-capture", () =>
            page.evaluate(async () => {
              const { endpoint } = window.pageProbe.mobile;
              if (!endpoint.prepareLocal || !endpoint.flushPublications)
                throw new Error("移动验证缺少捕获或发布端口");
              await endpoint.prepareLocal();
              await endpoint.flushPublications();
            })
          );
          await verifyRestart("-facts");
        }
        await measure("first-reconcile", reconcile);
        if (receiptTest) await verifyRestart("");
        if (process.env.TAU_FACT_AUDIT_ONLY === "1") {
          await page.evaluate(() => window.pageProbe.mobile.close());
          expect(await port.request({ action: "snapshotInventory" })).toBe(0);
          return;
        }
        await write();
        if (receiptTest) {
          // 只在页差证据已持久化后要求命中。提交和写证据之间崩溃时必须退回全验。
          await port.request({ action: "snapshotEvidenceFlushed" });
          await restart();
          await measure("reopen-pending", open);
          await measure("pending-reconcile", reconcile);
        } else await measure("first-change", reconcile);
      }
      if (!captureFirst) {
        await write();
        await measure("small", reconcile);
      }
      for (let i = 0; i < 80; i++) await write();
      await measure("offline", reconcile);
      const send = async () => {
        const frame = peer ? peer.frames().at(-1) : remoteFrame(driver, configuration.profileHash);
        if (!frame) throw new Error("remote frame absent");
        const data = Array.from(frame);
        await page.evaluate(async data => {
          const client = window.pageProbe;
          await client.mobile.endpoint.receive(new Uint8Array(data));
          await client.mobile.endpoint.reconcile();
        }, data);
      };
      if (peer) {
        peer.write(db => {
          const add = db.prepare("INSERT INTO facts(value,score) VALUES(?,0)");
          for (let i = 0; i < 128; i++) add.run("batch-" + mib + "-" + i);
        });
        await measure("batch", send);
        peer.write(db => db.prepare("UPDATE facts SET value=? WHERE id=1").run("remote-" + mib));
      }
      race = true;
      await measure("race", async () => {
        await expect(send()).rejects.toThrow("REPLICA_CAPTURE_PENDING");
        await send();
      });
      expect(race).toBe(false);
      if (receiptTest) await verifyRestart("-changed");
      if (factMiB) {
        expect(driver.db.prepare("SELECT title,score FROM notes WHERE id=1").get()).toEqual({
          title: "remote",
          score: 83n,
        });
        expect(driver.db.prepare("SELECT count(*) FROM replica_events").pluck().get()).toBe(84n);
        expect(driver.db.prepare("SELECT count(*) FROM replica_outbox").pluck().get()).toBe(83n);
        expect(driver.db.prepare("SELECT next_sequence FROM replica_state").pluck().get()).toBe(
          83n
        );
        expect(
          driver.db
            .prepare("SELECT count(*) FROM replica_applications WHERE status='applied'")
            .pluck()
            .get()
        ).toBe(84n);
        expect(
          driver.db
            .prepare("SELECT count(*) FROM replica_identity WHERE local_key IS NOT NULL")
            .pluck()
            .get()
        ).toBe(BigInt(mib * 16));
      } else
        expect(driver.db.prepare("SELECT value,score FROM facts WHERE id=1").get()).toEqual({
          value: "remote-" + mib,
          score: BigInt(races * 82),
        });
      if (receiptTest) {
        await restart();
        driver.db.exec("UPDATE notes SET title='forged' WHERE id=1");
        await measure("tampered", open);
        await expect(reconcile()).rejects.toThrow(/未进入复制事务/);
        expect(driver.db.prepare("SELECT title FROM notes WHERE id=1").pluck().get()).toBe(
          "forged"
        );
      }
      await page.evaluate(() => {
        Reflect.get(window, "probeGap")(true);
        return window.pageProbe.mobile.close();
      });
      expect(await port.request({ action: "snapshotInventory" })).toBe(0);
      if (process.env.TAU_STORAGE_FAULT) expect(nativeLeases).toBeGreaterThan(0);
    }
  } finally {
    await browser.close();
    await server.close();
    await port.close();
    peer?.close();
    store.close();
    rmSync(path, { force: true });
  }
}

function remoteFrame(driver: ReplicaDriver, profile: string) {
  const ref = new ReplicaIdentities(driver.db).binding("notes", [sqlValue(1n)])?.ref;
  if (!ref) throw new Error("missing baseline identity");
  return encodeReplicaEvent({
    protocol: 1,
    source: identity.source,
    epoch: identity.epoch,
    profile,
    actor: "remote",
    id: "remote#1",
    clock: "100",
    sequence: "1",
    dependencies: [],
    mutations: [
      {
        kind: "update",
        row: ref,
        fields: { title: { kind: "values", values: [sqlValue("remote")] } },
      },
    ],
  });
}
it.runIf(process.env.TAU_PAGE_BENCH === "1")(
  "普通规划只按需读取未变化的大库存量",
  () => runBenchmark(),
  600000
);
it.runIf(process.env.TAU_FACT_PAGE_BENCH === "1")(
  "同步事实大库冷开、首轮核验、持续写入与竞争重规划",
  async () => {
    const sizes = [100, 1024].filter(
      size => !process.env.TAU_FACT_MIB || size === Number(process.env.TAU_FACT_MIB)
    );
    if (!sizes.length) throw new Error("TAU_FACT_MIB 仅支持 100、1024");
    for (const size of sizes) await runBenchmark(size);
  },
  3600000
);

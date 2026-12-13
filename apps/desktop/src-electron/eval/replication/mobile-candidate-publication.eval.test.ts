// @vitest-environment node
import { expect, it } from "vitest";
import Database from "better-sqlite3";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import sharp from "sharp";
import { QrCodeSvg, decodeQrFromImageData } from "@tau/shared/qr-code";
import { readReplicaPairing } from "@tau/database-replication/registration";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  readdirSync,
  lstatSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { build, createServer } from "vite";
import { chromium } from "@playwright/test";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { ReplicaStore } from "@tau/database-replication/store";
import { AutomaticReplicaSync, libraryObjectRoot } from "@tau/database-replication/transport";
import { replicaMetadataPolicies, type TablePolicy } from "@tau/db-schema/replication";
import SCHEMA_REVISION from "@tau/db-schema/schema/main-version.json";
import { libraryIdentityReplicationPolicy } from "@tau/db-schema/schema/main/11_content_contracts.replication.ts";
import { ensureMainSchema } from "../../main/modules/main-schema";
import { ContentIdentityTable } from "@tau/database-replication/main/entity-identities";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import {
  LoopbackReplicaProvider,
  startLocalReplicaRelay,
} from "../../main/modules/database-replication/local-relay";
import { mountStorage, restrictWorker } from "./native-storage-validation";
import { nativeResourcePort } from "./native-resource-port";
import type { MobileCandidateFixture } from "../../../../mobile/validation/replication/candidate-fixture";

it.runIf(process.env.TAU_MOBILE_CANDIDATE_PUBLICATION === "1")(
  "生产移动基线在四个耐久发布点被SIGKILL后沿原目标恢复，保全真实捕获和新输入",
  async () => {
    const directory = resolve(
      "../../output/replica-business/mobile-candidate-publication",
      randomUUID()
    );
    mkdirSync(directory, { recursive: true });
    const site = join(directory, "site");
    await build({
      configFile: false,
      root: resolve("../mobile"),
      logLevel: "error",
      build: {
        outDir: site,
        rolldownOptions: { input: resolve("../mobile/validation/replication/candidate.html") },
      },
    });
    const sourceDb = new Database(join(directory, "source.db"));
    ensureMainSchema(sourceDb);
    const identity = ContentIdentityTable.establishBaseline(sourceDb);
    sourceDb.exec(
      "WITH RECURSIVE n(i) AS(SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<1024) INSERT INTO home_panel_layout SELECT 'baseline-'||i,i,0,1 FROM n"
    );
    const policies: Record<string, TablePolicy> = Object.fromEntries(
      readReplicationCatalog(sourceDb).map(table => [table.name, { scope: "local" }])
    );
    policies.library_identity = libraryIdentityReplicationPolicy;
    policies.home_panel_layout = {};
    const source = await ReplicaStore.open(
      new ReplicaDriver({}, sourceDb),
      { source: identity.sourceId, epoch: "candidate-pairing", actor: "candidate-source" },
      policies
    );
    const relay = await startLocalReplicaRelay({ database: join(directory, "relay.db") });
    const sync = new AutomaticReplicaSync(
      source,
      new LoopbackReplicaProvider(relay.url, relay.token),
      SCHEMA_REVISION,
      60000
    );
    let root = "",
      port: ReturnType<typeof nativeResourcePort> | undefined,
      killed = false;
    const original = () => join(root, "replica-candidates/candidate-clean/data.db");
    const destination = () => join(root, "replica-libraries/paired.db/candidate-clean/data.db");
    const open = () =>
      (port ??= nativeResourcePort(root, join(root, "native.log"), {
        test: "database::replica_library::tests::native_replica_library_ports",
        environment: {},
        marker: "TAU_NATIVE_CANDIDATE_REPLY:",
      }));
    const stop = async () => {
      const previous = port;
      port = undefined;
      if (!previous) return;
      try {
        await previous.close();
      } catch (error) {
        if (!killed || !(error instanceof Error) || !error.message.includes("exited 101"))
          throw error;
      }
      killed = false;
    };
    const requests: { method: string; path: string }[] = [];
    const server = await createServer({
      configFile: false,
      root: site,
      logLevel: "error",
      plugins: [
        {
          name: "mobile-publication-native-contract",
          configureServer(current) {
            mountStorage(current, open);
            current.middlewares.use((request, response, next) => {
              if (/^\/(objects|changes)(\/|\?|$)/.test(request.url ?? ""))
                requests.push({ method: request.method ?? "", path: request.url ?? "" });
              if (request.url !== "/candidate-native/clean") {
                next();
                return;
              }
              void (async () => {
                try {
                  let body = "";
                  for await (const chunk of request) body += String(chunk);
                  const input = JSON.parse(body) as {
                    action: string;
                    name?: string;
                    fault?: string;
                  };
                  let result: unknown;
                  if (input.action === "reopen") {
                    await stop();
                    result = true;
                  } else if (input.action === "backup") {
                    if (!input.name || !/^(before|after-install)$/.test(input.name))
                      throw new Error("invalid candidate backup name");
                    const db = new Database(original(), { readonly: true, fileMustExist: true });
                    try {
                      await db.backup(join(root, input.name + ".db"));
                    } finally {
                      db.close();
                    }
                    result = true;
                  } else {
                    if (input.action === "publish" && input.fault) killed = true;
                    result = await open().request(input);
                  }
                  response.setHeader("content-type", "application/json");
                  response.end(JSON.stringify({ result }));
                } catch (error) {
                  response.statusCode = 500;
                  response.setHeader("content-type", "application/json");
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
        fs: { allow: [resolve("../..")] },
        proxy: { "/objects": relay.url, "/changes": relay.url },
      },
    });
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    const reports: unknown[] = [];
    const digest = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
    try {
      await sync.start();
      await server.listen();
      const address = server.httpServer?.address();
      if (!address || typeof address === "string") throw new Error("publication server absent");
      const origin = `http://127.0.0.1:${address.port}`;
      browser = await chromium.launch({
        headless: true,
        channel: process.env.TAU_BROWSER_CHANNEL ?? "chrome",
      });
      const pairing = JSON.stringify({
        format: "tau-replica-pairing",
        version: 1,
        sourceId: identity.sourceId,
        epoch: "candidate-pairing",
        profileHash: source.profile.hash,
        schemaRevision: SCHEMA_REVISION,
      });
      const svg = renderToStaticMarkup(
        createElement(QrCodeSvg, { value: pairing, size: 512, label: "Pairing" })
      );
      const { data, info } = await sharp(Buffer.from(svg))
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      const decoded = decodeQrFromImageData(new Uint8ClampedArray(data), info.width, info.height);
      if (!decoded) throw new Error("candidate pairing QR could not be decoded");
      expect(readReplicaPairing(decoded)).toEqual(readReplicaPairing(pairing));
      for (const stage of ["reserved", "moved", "ready", "registered"]) {
        const viaQr = stage === "reserved" || stage === "ready";
        root = join(directory, stage);
        mkdirSync(root);
        // 空目录会选中首个发布的资料库；验证保留已有活动库需要先提供原登记。
        writeFileSync(
          join(root, "setting.json"),
          JSON.stringify({
            database: { active: "data.db", databases: [{ name: "data.db", version: 1 }] },
          })
        );
        const context = await browser.newContext();
        const page = await context.newPage();
        await restrictWorker(page, site);
        const errors: string[] = [];
        page.on("pageerror", error => errors.push(error.message));
        const fixture: MobileCandidateFixture = {
          name: "clean",
          pairing: viaQr ? decoded : pairing,
          policies: { ...policies, ...replicaMetadataPolicies },
          relayUrl: origin,
          relayToken: relay.token,
        };
        await page.goto(`${origin}/validation/replication/candidate.html`);
        await page.waitForFunction(() => typeof window.runMobileCandidateBrowser === "function");
        const installed = await page.evaluate(
          value => window.runMobileCandidateBrowser(value),
          fixture
        );
        expect(
          installed.fullGateRetained && installed.leaseReleased && installed.activeScopePreserved
        ).toBe(true);
        await open().request({
          action: "candidateInput",
          request: {
            id: "candidate-clean",
            name: "paired.db",
            intent: JSON.parse(
              readFileSync(join(root, "replica-candidates/candidate-clean/candidate.json"), "utf8")
            ).request.intent,
          },
        });
        await stop();
        const candidate = join(root, "replica-candidates/candidate-clean");
        const external = join(candidate, "external");
        mkdirSync(external);
        const session = new Database(join(external, "session.sqlite"));
        session.exec(
          "CREATE TABLE retained(value BLOB NOT NULL,large INTEGER NOT NULL);INSERT INTO retained VALUES(x'00FF0100',9007199254740993)"
        );
        session.close();
        writeFileSync(
          join(external, "attachment.bin"),
          Buffer.from(Array.from({ length: 131071 }, (_, i) => i % 256))
        );
        const manifest: Record<string, { kind: string; sha256?: string }> = {};
        const record = (relative: string) => {
          const path = join(candidate, relative);
          const info = lstatSync(path);
          if (info.isDirectory()) {
            manifest[relative] = { kind: "directory" };
            for (const name of readdirSync(path)) record(relative ? `${relative}/${name}` : name);
          } else {
            if (!info.isFile()) throw new Error("unexpected special candidate file");
            manifest[relative] = { kind: "file", sha256: digest(path) };
          }
        };
        record("");
        writeFileSync(join(root, "before-manifest.json"), JSON.stringify(manifest, null, 2));
        writeFileSync(join(root, "before-publication.db"), readFileSync(original()));
        const before = digest(original());
        const crashed = await page.evaluate(value => window.publishMobileCandidateBrowser(value), {
          ...fixture,
          fault: stage,
        });
        expect(crashed.failed).toContain("exited 101");
        expect(crashed.fullGateRetained && crashed.activeScopePreserved).toBe(true);
        await stop();
        expect(readFileSync(join(root, "native.log"), "utf8")).toMatch(/signal: 9, SIGKILL/);
        expect(existsSync(original())).toBe(stage === "reserved");
        expect(existsSync(destination())).toBe(stage !== "reserved");
        if (stage !== "reserved") expect(digest(destination())).toBe(before);
        const visible = stage === "ready" || stage === "registered";
        if (visible) await open().request({ action: "publishedInput", database: "paired.db" });
        await stop();
        const beforeRetry = digest(
          visible ? destination() : stage === "reserved" ? original() : destination()
        );
        await page.reload();
        await page.waitForFunction(
          () => typeof window.publishMobileCandidateBrowser === "function"
        );
        const resumed = await page.evaluate(
          value => window.publishMobileCandidateBrowser(value),
          fixture
        );
        expect(resumed.failed).toBeUndefined();
        expect(resumed.database).toBe("paired.db");
        expect(resumed.registration).toEqual(installed.registration);
        expect(resumed.fullGateRetained && resumed.activeScopePreserved).toBe(true);
        await stop();
        expect(digest(destination())).toBe(beforeRetry);
        writeFileSync(join(root, "after-first-resume.db"), readFileSync(destination()));
        if (!visible) await open().request({ action: "publishedInput", database: "paired.db" });
        await stop();
        const inputHash = digest(destination());
        expect(existsSync(original())).toBe(false);
        expect(existsSync(join(root, "paired.db"))).toBe(false);
        const db = new Database(destination(), { readonly: true, fileMustExist: true });
        try {
          expect(
            db
              .prepare("SELECT sort FROM home_panel_layout WHERE panel_id='published-native-input'")
              .safeIntegers()
              .pluck()
              .get()
          ).toBe(9007199254740993n);
          expect(
            db.prepare("SELECT count(*) FROM replica_capture_batches").pluck().get()
          ).toBeGreaterThan(0);
          expect(db.prepare("SELECT * FROM replica_events").all()).toEqual([]);
          await db.backup(join(root, "after-retry.db"));
        } finally {
          db.close();
        }
        const repeated = await page.evaluate(
          value => window.publishMobileCandidateBrowser(value),
          fixture
        );
        expect(repeated.failed).toBeUndefined();
        await stop();
        expect(digest(destination())).toBe(inputHash);
        const setting = JSON.parse(readFileSync(join(root, "setting.json"), "utf8"));
        expect(setting.database.active).toBe("data.db");
        expect(errors).toEqual([]);
        reports.push({
          stage,
          input: viaQr ? "qr" : "text",
          before,
          beforeRetry,
          inputHash,
          installed,
          crashed,
          resumed,
          repeated,
        });
        await context.close();
      }
      const library = libraryObjectRoot(identity.sourceId, "candidate-pairing");
      expect(sync.libraryRoot).toBe(library);
      const discovery = new Set(
        ["schema/", "data/epoch-1/rollups/manifests/"].map(
          suffix => "/objects?prefix=" + encodeURIComponent(library + suffix)
        )
      );
      const listed = new Set<string>();
      for (const request of requests) {
        expect(request.method).toBe("GET");
        if (request.path.startsWith("/objects/")) {
          expect(decodeURIComponent(request.path).startsWith("/objects/" + library)).toBe(true);
        } else {
          listed.add(request.path);
        }
      }
      expect(listed).toEqual(discovery);
      expect(requests.some(request => request.path.startsWith("/objects/"))).toBe(true);
      writeFileSync(
        join(directory, "summary.json"),
        JSON.stringify({ directory, reports, requests, fullObjectiveComplete: false }, null, 2)
      );
      console.info(`[mobile-candidate-publication] ${directory}`);
    } finally {
      await browser?.close();
      await server.close();
      await stop();
      await sync.stop();
      await relay.close();
      source.close();
    }
  },
  360000
);

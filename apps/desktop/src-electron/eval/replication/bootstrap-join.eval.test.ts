// @vitest-environment node
import { expect, it } from "vitest";
import Database from "better-sqlite3";
import { mkdirSync, writeFileSync, createReadStream } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { build, createServer } from "vite";
import { chromium } from "@playwright/test";
import schema from "@tau/db-schema/schema/main.sql?raw";
import { libraryIdentityReplicationPolicy } from "@tau/db-schema/schema/main/11_content_contracts.replication.ts";
import SCHEMA_REVISION from "@tau/db-schema/schema/main-version.json";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { replicaMetadataPolicies, type TablePolicy } from "@tau/db-schema/replication";
import { ReplicaStore } from "@tau/database-replication/store";
import { AutomaticReplicaSync } from "@tau/database-replication/transport";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import {
  startLocalReplicaRelay,
  LoopbackReplicaProvider,
} from "../../main/modules/database-replication/local-relay";
import { nativeResourcePort } from "./native-resource-port";
import type { MobileJoinFixture } from "../../../../mobile/validation/replication/join-fixture";

it.runIf(process.env.TAU_MOBILE_JOIN_BROWSER === "1")(
  "生产移动首次加入保留原目标、旧队列及失败原件，崩溃重开后原基线与新增修改分别接纳",
  async () => {
    const directory = resolve("../../output/replica-business/mobile-join", randomUUID());
    mkdirSync(directory, { recursive: true });
    const site = join(directory, "site");
    await build({
      configFile: false,
      root: resolve("../mobile"),
      logLevel: "error",
      build: {
        outDir: site,
        rolldownOptions: { input: resolve("../mobile/validation/replication/join.html") },
      },
    });
    const sql =
      schema +
      ";CREATE TABLE join_commit_parent(id INTEGER PRIMARY KEY);CREATE TABLE join_commit_child(id INTEGER PRIMARY KEY,parent INTEGER REFERENCES join_commit_parent(id) DEFERRABLE INITIALLY DEFERRED);CREATE TABLE join_facts(id INTEGER PRIMARY KEY AUTOINCREMENT,label TEXT NOT NULL,wide INTEGER NOT NULL,bytes BLOB NOT NULL);CREATE TABLE join_refs(id INTEGER PRIMARY KEY AUTOINCREMENT,owner INTEGER NOT NULL REFERENCES join_facts(id));";
    const initialize = (file: string, generation: string, source = false) => {
      const db = new Database(file);
      db.exec(sql);
      if (source)
        db.prepare("INSERT INTO library_identity VALUES(1,'library','base',NULL,1)").run();
      db.prepare("INSERT INTO schema_meta VALUES('local_generation',?,1)").run(generation);
      db.prepare("INSERT INTO schema_meta VALUES('main_schema_version',?,1)").run(
        String(SCHEMA_REVISION)
      );
      return db;
    };
    const sourceDatabase = initialize(join(directory, "source.db"), "source-generation", true);
    sourceDatabase.exec(
      "INSERT INTO home_panel_layout VALUES('edited',0,0,1),('protected',7,0,1);WITH RECURSIVE n(i) AS(SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<1024) INSERT INTO home_panel_layout SELECT 'baseline-'||i,i,0,1 FROM n;INSERT INTO join_facts VALUES(2,'first',9007199254740993,x'00FF'),(50,'second',9223372036854775806,x'FE0100');INSERT INTO join_refs(owner)VALUES(2),(50);"
    );
    const policies: Record<string, TablePolicy> = Object.fromEntries(
      readReplicationCatalog(sourceDatabase).map(table => [
        table.name,
        ["home_panel_layout", "join_facts", "join_refs"].includes(table.name)
          ? {}
          : { scope: "local" },
      ])
    );
    policies.library_identity = libraryIdentityReplicationPolicy;
    const source = await ReplicaStore.open(
      new ReplicaDriver({}, sourceDatabase),
      { source: "library", epoch: "paired", actor: "join-source" },
      policies
    );
    const relay = await startLocalReplicaRelay({ database: join(directory, "relay.db") });
    const sourceSync = new AutomaticReplicaSync(
      source,
      new LoopbackReplicaProvider(relay.url, relay.token),
      SCHEMA_REVISION,
      60000
    );
    let active: { name: string; port: ReturnType<typeof nativeResourcePort> } | undefined;
    const open = (name: string) =>
      nativeResourcePort(directory, join(directory, `${name}-native.log`), {
        test: "database::capture::tests::native_capture_ports",
        environment: { TAU_NATIVE_CAPTURE_DB: join(directory, `${name}.db`) },
        marker: "TAU_NATIVE_CAPTURE_REPLY:",
      });
    const stop = async () => {
      const current = active;
      active = undefined;
      if (current)
        await current.port.close().catch(error => {
          if (!(error instanceof Error) || !/(?:96|98)/.test(error.message)) throw error;
        });
    };
    const fixture: MobileJoinFixture = {
      policies: { ...policies, ...replicaMetadataPolicies },
      configurations: {},
      relayToken: relay.token,
      pairing: JSON.stringify({
        format: "tau-replica-pairing",
        version: 1,
        sourceId: "library",
        epoch: "paired",
        profileHash: source.profile.hash,
        schemaRevision: SCHEMA_REVISION,
      }),
    };
    const hashes: Record<string, string> = {};
    const digest = async (file: string) => {
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(file)) hash.update(chunk);
      return hash.digest("hex");
    };
    for (const name of [
      "dirty",
      "pending",
      "different",
      "race",
      "forged",
      "scope-forged",
      "faults",
    ]) {
      const generation = `join-${name}`;
      const db = initialize(join(directory, `${name}.db`), generation);
      if (name === "dirty") db.exec("INSERT INTO home_panel_layout VALUES('keep-original',19,1,2)");
      if (name === "different")
        db.exec("INSERT INTO library_identity VALUES(1,'another-library','another-base',NULL,9)");
      if (name === "pending")
        db.exec(
          "INSERT INTO replica_inbox(encoding_id,payload,status)VALUES('old-unconfirmed',x'00FF0100','received')"
        );
      db.close();
      hashes[name] = await digest(join(directory, `${name}.db`));
      fixture.configurations[name] = {
        sourceId: "library",
        generation,
        epoch: "paired",
        actor: `join-${name}`,
        profileHash: source.profile.hash,
        tables: source.profile.tables.map(table => table.name).sort(),
      };
    }
    const server = await createServer({
      configFile: false,
      root: site,
      logLevel: "error",
      plugins: [
        {
          name: "join-native-validation",
          configureServer(current) {
            current.middlewares.use((request, response, next) => {
              const match =
                /^\/replica-native\/(dirty|pending|different|race|forged|scope-forged|faults)$/.exec(
                  request.url ?? ""
                );
              if (!match) {
                next();
                return;
              }
              void (async () => {
                try {
                  const name = match[1];
                  if (!name) throw new Error("join case name missing");
                  let body = "";
                  for await (const chunk of request) body += String(chunk);
                  const input = JSON.parse(body) as { action: string; name?: string };
                  let result: unknown;
                  if (!active || active.name !== name) {
                    await stop();
                    active = { name, port: open(name) };
                  }
                  if (input.action === "reopen") {
                    await stop();
                    active = { name, port: open(name) };
                    result = true;
                  } else if (input.action === "backup") {
                    if (!input.name || !/^[a-z-]+\.db$/.test(input.name))
                      throw new Error("invalid backup name");
                    const db = new Database(join(directory, `${name}.db`), {
                      readonly: true,
                      fileMustExist: true,
                    });
                    try {
                      await db.backup(join(directory, `${name}-${input.name}`));
                    } finally {
                      db.close();
                    }
                    result = true;
                  } else if (input.action === "editSource") {
                    source.write(db =>
                      db.exec(
                        "UPDATE home_panel_layout SET hidden=1,update_time=2 WHERE panel_id='edited'"
                      )
                    );
                    await sourceDatabase.backup(join(directory, "after-source-edit.db"));
                    await sourceSync.flush();
                    result = true;
                  } else if (input.action === "flushSource") {
                    await sourceSync.flush();
                    result = true;
                  } else result = await active.port.request(input);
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
        host: "127.0.0.1",
        port: 0,
        fs: { allow: [resolve("../..")] },
        proxy: { "/objects": relay.url, "/changes": relay.url },
      },
    });
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    try {
      await sourceSync.start();
      await sourceDatabase.backup(join(directory, "baseline-source.db"));
      await server.listen();
      const address = server.httpServer?.address();
      if (!address || typeof address === "string") throw new Error("join validation server absent");
      browser = await chromium.launch({
        headless: true,
        channel: process.env.TAU_BROWSER_CHANNEL ?? "chrome",
      });
      const page = await browser.newPage();
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.goto(`http://127.0.0.1:${address.port}/validation/replication/join.html`);
      await page.waitForFunction(
        () => typeof window.runMobileJoinBrowser === "function",
        {},
        { timeout: 30000 }
      );
      const result = await page.evaluate(value => window.runMobileJoinBrowser(value), fixture);
      expect(errors).toEqual([]);
      await stop();
      await sourceSync.stop();
      await sourceDatabase.backup(join(directory, "final-source.db"));
      for (const name of ["dirty", "pending", "different"])
        expect(await digest(join(directory, `${name}.db`))).toBe(hashes[name]);
      const target = new Database(join(directory, "faults.db"), {
        readonly: true,
        fileMustExist: true,
      });
      try {
        expect(
          target.prepare("SELECT sort,hidden FROM home_panel_layout WHERE panel_id='edited'").get()
        ).toEqual({ sort: 42, hidden: 1 });
        expect(
          target.prepare("SELECT * FROM home_panel_layout ORDER BY panel_id").safeIntegers().all()
        ).toEqual(
          sourceDatabase
            .prepare("SELECT * FROM home_panel_layout ORDER BY panel_id")
            .safeIntegers()
            .all()
        );
        expect(
          target
            .prepare(
              "SELECT p.label,p.wide,p.bytes FROM join_facts p JOIN join_refs r ON r.owner=p.id ORDER BY p.label"
            )
            .safeIntegers()
            .all()
        ).toEqual(
          sourceDatabase
            .prepare(
              "SELECT p.label,p.wide,p.bytes FROM join_facts p JOIN join_refs r ON r.owner=p.id ORDER BY p.label"
            )
            .safeIntegers()
            .all()
        );
        expect(target.prepare("SELECT count(*) FROM replica_capture_batches").pluck().get()).toBe(
          0
        );
        expect(
          target.prepare("SELECT actor_id FROM replica_state WHERE id='main'").pluck().get()
        ).toBe((result.cases.faults as { registration: { actor: string } }).registration.actor);
      } finally {
        target.close();
      }
      writeFileSync(
        join(directory, "summary.json"),
        JSON.stringify(
          { directory, ...result, originalHashes: hashes, sourceProfile: source.profile.hash },
          null,
          2
        )
      );
      writeFileSync(
        resolve("../../output/replica-business/mobile-join-latest.json"),
        JSON.stringify({ directory }, null, 2)
      );
    } finally {
      await browser?.close();
      await server.close();
      await stop();
      await sourceSync.stop();
      await relay.close();
      source.close();
    }
  },
  480000
);

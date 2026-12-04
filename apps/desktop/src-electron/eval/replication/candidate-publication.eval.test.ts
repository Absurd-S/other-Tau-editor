// @vitest-environment node
import { expect, it, vi } from "vitest";
vi.mock("electron");
vi.mock("../../main/modules/video-note-index-queue");
import Database from "better-sqlite3";
import { randomUUID, createHash } from "node:crypto";
import {
  mkdirSync,
  writeFileSync,
  readFileSync,
  copyFileSync,
  statSync,
  existsSync,
} from "node:fs";
import { join, resolve, delimiter } from "node:path";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { setTimeout as waitForLeaseExpiry } from "node:timers/promises";
import { build } from "esbuild";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { ReplicaStore } from "@tau/database-replication/store";
import { ReplicaRegistrations } from "@tau/database-replication/registration";
import { AutomaticReplicaSync } from "@tau/database-replication/transport";
import type { TablePolicy } from "@tau/db-schema/replication";
import SCHEMA_REVISION from "@tau/db-schema/schema/main-version.json";
import { libraryIdentityReplicationPolicy } from "@tau/db-schema/schema/main/11_content_contracts.replication.ts";
import { ensureMainSchema, assertCurrentMainSchema } from "../../main/modules/main-schema";
import { ContentIdentityTable } from "@tau/database-replication/main/entity-identities";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { DesktopReplicaHost } from "../../main/modules/database-replication/host";
import { restoreDesktopReplicaRegistration } from "../../main/modules/database-replication/registration";
import {
  startLocalReplicaRelay,
  LoopbackReplicaProvider,
} from "../../main/modules/database-replication/local-relay";
import { installDesktopReplicaLibrary } from "../../main/services/library-storage/replica-installation";
import type { PublicationProcessSpec } from "./candidate-publication-process";

it.runIf(process.env.TAU_DESKTOP_CANDIDATE_PUBLICATION === "1")(
  "真实进程在候选发布的五处被杀后保留完整资料和未确认增量，租约过期后只恢复原目标",
  async () => {
    const directory = resolve("../../output/replica-business/candidate-publication", randomUUID());
    mkdirSync(directory, { recursive: true });
    const require = createRequire(import.meta.url),
      executable = join(directory, "process.cjs");
    await build({
      absWorkingDir: resolve(),
      entryPoints: [resolve(__dirname, "candidate-publication-process.ts")],
      outfile: executable,
      bundle: true,
      platform: "node",
      format: "cjs",
      loader: { ".sql": "text" },
      plugins: [
        {
          name: "publication-fixture-boundaries",
          setup(builder) {
            builder.onResolve({ filter: /^better-sqlite3$/ }, () => ({
              path: require.resolve("better-sqlite3"),
              external: true,
            }));
            builder.onResolve({ filter: /\.sql\?raw$/ }, args =>
              builder.resolve(args.path.slice(0, -4), {
                resolveDir: args.resolveDir,
                kind: args.kind,
              })
            );
            builder.onResolve({ filter: /^electron$/ }, () => ({
              path: "electron",
              namespace: "fixture",
            }));
            builder.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
              contents: "export const app = {}; export const safeStorage = {};",
            }));
          },
        },
      ],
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
      { source: identity.sourceId, epoch: "publication", actor: "source" },
      policies
    );
    const relay = await startLocalReplicaRelay({ database: join(directory, "relay.db") });
    const provider = new LoopbackReplicaProvider(relay.url, relay.token),
      sync = new AutomaticReplicaSync(source, provider, SCHEMA_REVISION, 60000);
    const cases = ["ready", "link", "marker-before", "marker-after", "registry-after"] as const;
    const scopes: {
      name: string;
      directory: string;
      input: PublicationProcessSpec;
      beforeHash: string;
      actor: string;
    }[] = [];
    const runs: unknown[] = [];
    const hash = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
    const run = (scope: string, operation: string) =>
      new Promise<{
        code: number | null;
        signal: NodeJS.Signals | null;
        output: string;
        error: string;
      }>((done, reject) => {
        const child = spawn(process.execPath, [executable, scope, operation], {
          cwd: resolve(),
          env: {
            ...process.env,
            NODE_PATH: [resolve("node_modules"), process.env.NODE_PATH]
              .filter(Boolean)
              .join(delimiter),
          },
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 30000,
          killSignal: "SIGKILL",
        });
        let output = "",
          error = "";
        child.stdout.on("data", chunk => {
          output += chunk;
        });
        child.stderr.on("data", chunk => {
          error += chunk;
        });
        child.on("error", reject);
        child.on("close", (code, signal) => done({ code, signal, output, error }));
      });
    try {
      await sync.start();
      for (const name of cases) {
        const folder = join(directory, name),
          profileDirectory = join(folder, "profile"),
          parent = join(folder, "selected");
        mkdirSync(profileDirectory, { recursive: true });
        const records = new Map<string, string>();
        const registrations = new ReplicaRegistrations({
          async read(key) {
            return records.get(key);
          },
          async compare(key, expected, value) {
            if (records.get(key) !== expected) return false;
            records.set(key, value);
            return true;
          },
        });
        const input = {
          profileDirectory,
          parent,
          id: `candidate-${name}`,
          name: "配对的资料",
          enrollment: {
            initialization: "join" as const,
            providerId: "fixture.bytes",
            pairing: JSON.stringify({
              format: "tau-replica-pairing",
              version: 1,
              sourceId: identity.sourceId,
              epoch: "publication",
              profileHash: source.profile.hash,
              schemaRevision: SCHEMA_REVISION,
            }),
          },
          registrations,
          policies: () => policies,
          check: () => undefined,
        };
        const installed = await installDesktopReplicaLibrary({
          ...input,
          checkpointProvider: provider,
        });
        const file = join(installed.directory, "data.db"),
          db = new Database(file),
          host = new DesktopReplicaHost(() => undefined);
        await restoreDesktopReplicaRegistration({
          name: input.name,
          database: db,
          generation: input.id,
          registrations,
          host,
          provider: async () => {
            throw new Error("candidate editing must remain offline");
          },
          resourceDirectory: join(installed.directory, "resources"),
          assertCurrentSchema: () => assertCurrentMainSchema(db),
          policies: () => policies,
        });
        const operations = [
          "UPDATE home_panel_layout SET sort=2048 WHERE panel_id='baseline-1'",
          "UPDATE home_panel_layout SET hidden=1 WHERE panel_id='baseline-2'",
        ];
        try {
          const managed = await host.open(input.name, db, {
            databaseName: input.name,
            connectionId: name,
          });
          for (const sql of operations) managed.prepare(sql).run();
        } finally {
          await host.close(input.name);
        }
        copyFileSync(file, join(folder, "before.db"));
        writeFileSync(join(folder, "operations.json"), JSON.stringify(operations));
        mkdirSync(join(installed.directory, "originals", "nested"), { recursive: true });
        mkdirSync(join(installed.directory, "empty-holder"));
        const bytes = Buffer.alloc(131071);
        for (let index = 0; index < bytes.length; index++) bytes[index] = (index * 37) % 256;
        writeFileSync(join(installed.directory, "originals", "nested", "原件.bin"), bytes);
        mkdirSync(join(installed.directory, "sessions"));
        const session = new Database(join(installed.directory, "sessions", "history.db"));
        session.exec(
          "CREATE TABLE originals(id INTEGER PRIMARY KEY,bytes BLOB,wide INTEGER);INSERT INTO originals VALUES(1,x'00FF0100',9007199254740993)"
        );
        session.close();
        const spec: PublicationProcessSpec = {
          profileDirectory,
          parent,
          id: input.id,
          name: input.name,
          enrollment: input.enrollment,
          policies,
          records: [...records],
        };
        writeFileSync(join(folder, "process-spec.json"), JSON.stringify(spec));
        scopes.push({
          name,
          directory: folder,
          input: spec,
          beforeHash: hash(file),
          actor: installed.registration.actor,
        });
      }
      await sync.stop();
      const crashes = await Promise.all(
        scopes.map(async scope => {
          const result = await run(scope.directory, scope.name);
          writeFileSync(join(scope.directory, "crash.json"), JSON.stringify(result));
          expect(result.signal, result.error).toBe("SIGKILL");
          expect(result.code).toBeNull();
          const file = join(
            scope.input.profileDirectory,
            "replica-candidates",
            scope.input.id,
            "data.db"
          );
          expect(hash(file)).toBe(scope.beforeHash);
          const blocked = await run(scope.directory, "resume");
          expect(blocked.code, blocked.error).toBe(1);
          expect(blocked.error).toContain("此数据库正在同步");
          writeFileSync(join(scope.directory, "lease-blocked.json"), JSON.stringify(blocked));
          return {
            scope,
            result,
            lease: statSync(
              join(scope.input.profileDirectory, "replica-candidates", scope.input.id + ".lock")
            ).mtimeMs,
          };
        })
      );
      // 环境门控压力真实等待死亡进程的共用心跳过期，不改mtime、不删除锁或队列。
      const expires = Math.max(...crashes.map(value => value.lease)) + 121000;
      writeFileSync(
        join(directory, "waiting-for-leases.json"),
        JSON.stringify({ expires, crashes: cases.length })
      );
      await waitForLeaseExpiry(Math.max(0, expires - Date.now()));
      for (const { scope, result: crash } of crashes) {
        const resumed = await run(scope.directory, "resume");
        writeFileSync(join(scope.directory, "resumed.json"), JSON.stringify(resumed));
        expect(resumed.code, resumed.error).toBe(0);
        const published = JSON.parse(resumed.output),
          target = join(published.location.root, published.location.name);
        expect(published.location.id).toBe(scope.input.id);
        expect(published.registration.actor).toBe(scope.actor);
        expect(hash(target)).toBe(scope.beforeHash);
        copyFileSync(target, join(scope.directory, "after.db"));
        const reopened = await run(scope.directory, "resume");
        expect(reopened.code, reopened.error).toBe(0);
        expect(JSON.parse(reopened.output).location).toEqual(published.location);
        expect(hash(target)).toBe(scope.beforeHash);
        expect(
          existsSync(
            join(scope.input.profileDirectory, "replica-candidates", scope.input.id + ".lock")
          )
        ).toBe(false);
        runs.push({
          case: scope.name,
          crash,
          resumed,
          reopened,
          published,
          originalMainHash: scope.beforeHash,
        });
      }
      writeFileSync(
        join(directory, "summary.json"),
        JSON.stringify(
          {
            directory,
            runs,
            realLeaseExpiry: true,
            constructionOnly: true,
            fullObjectiveComplete: false,
          },
          null,
          2
        )
      );
      writeFileSync(
        resolve("../../output/replica-business/candidate-publication-latest.json"),
        JSON.stringify({ directory })
      );
    } finally {
      await sync.stop();
      await relay.close();
      source.close();
    }
  },
  240000
);

// @vitest-environment node
import { expect, it, vi } from "vitest";
vi.mock("electron");
vi.mock("../../main/modules/video-note-index-queue");
import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  writeFileSync,
  readFileSync,
  renameSync,
  copyFileSync,
  existsSync,
} from "node:fs";
import fs from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { cachedReplicaJoinRead } from "@tau/database-replication/rollup-join";
import { desktopReplicaJoinPages } from "../../main/modules/database-replication/join-pages";
import { createServer, request as relayRequest } from "node:http";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { ReplicaStore } from "@tau/database-replication/store";
import { ReplicaRegistrations } from "@tau/database-replication/registration";
import { AutomaticReplicaSync } from "@tau/database-replication/transport";
import { libraryIdentityReplicationPolicy } from "@tau/db-schema/schema/main/11_content_contracts.replication.ts";
import SCHEMA_REVISION from "@tau/db-schema/schema/main-version.json";
import {
  compileReplicationProfile,
  replicaMetadataPolicies,
  type TablePolicy,
} from "@tau/db-schema/replication";
import { bytesHash } from "@tau/database-replication/transport";
import {
  rememberMainReplicaProfile,
  rememberMainReplicaProfileStep,
  describeMainReplicaSchemaHistory,
} from "@tau/database-replication/main/profile-material";
import { ensureMainSchema } from "../../main/modules/main-schema";
import { ContentIdentityTable } from "@tau/database-replication/main/entity-identities";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { DesktopReplicaHost } from "../../main/modules/database-replication/host";
import { restoreDesktopReplicaRegistration } from "../../main/modules/database-replication/registration";
import { assertCurrentMainSchema } from "../../main/modules/main-schema";
import {
  LoopbackReplicaProvider,
  startLocalReplicaRelay,
} from "../../main/modules/database-replication/local-relay";
import { prepareDesktopReplicaLibrary } from "../../main/services/library-storage/replica-creation";
import { installDesktopReplicaLibrary } from "../../main/services/library-storage/replica-installation";

it("规划结构和加入端保全已发布的规则见证，等价SQL布局不会制造新的冷恢复上传", async () => {
  // 真实全库加入后，本机重建的列序和SQL格式曾制造第二份同指纹的公开见证。
  const source = new Database(":memory:"),
    target = new Database(":memory:");
  const metadata =
    "CREATE TABLE schema_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL,updated_at INTEGER NOT NULL)";
  const policies: Record<string, TablePolicy> = { schema_meta: { scope: "local" }, facts: {} };
  const compile = (db: Database.Database) =>
    compileReplicationProfile(readReplicationCatalog(db), policies, async bytes =>
      bytesHash(bytes)
    );
  try {
    source.exec(metadata + ";CREATE TABLE facts(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT)");
    const previous = await compile(source);
    rememberMainReplicaProfile(source, previous);
    const anchor = {
      sourceId: "source",
      generation: "generation",
      epoch: "epoch",
      actor: "actor",
      schemaRevision: SCHEMA_REVISION - 1,
      profileHash: previous.hash,
    };
    source.exec("ALTER TABLE facts ADD COLUMN score INTEGER");
    const current = await compile(source);
    rememberMainReplicaProfileStep(source, anchor, current, SCHEMA_REVISION);
    const original = await describeMainReplicaSchemaHistory(
      source,
      anchor,
      current,
      SCHEMA_REVISION
    );
    if (!original) throw new Error("fixture profile history missing");
    target.exec(
      metadata +
        ";CREATE TABLE facts(id INTEGER PRIMARY KEY AUTOINCREMENT,score INTEGER,title TEXT)"
    );
    const projected = await compile(target);
    expect(projected.hash).toBe(current.hash);
    const insert = target.prepare("INSERT INTO schema_meta VALUES(?,?,?)");
    for (const row of source.prepare("SELECT key,value,updated_at FROM schema_meta").all() as {
      key: string;
      value: string;
      updated_at: number;
    }[]) {
      if (row.key !== `replica:definition:${current.hash}`)
        insert.run(row.key, row.value, row.updated_at);
    }
    rememberMainReplicaProfile(target, projected);
    const material = JSON.parse(Buffer.from(original.bytes).toString()).steps.at(-1).material;
    insert.run(`replica:compiled:${current.hash}`, JSON.stringify(material), 1);
    const before = target.serialize();
    expect(
      (await describeMainReplicaSchemaHistory(target, anchor, projected, SCHEMA_REVISION))?.bytes
    ).toEqual(original.bytes);
    expect(target.serialize()).toEqual(before);
    target
      .prepare("UPDATE schema_meta SET value='{}' WHERE key=?")
      .run(`replica:compiled:${current.hash}`);
    await expect(
      describeMainReplicaSchemaHistory(target, anchor, projected, SCHEMA_REVISION)
    ).rejects.toThrow("REPLICA_PROFILE_MATERIAL_DAMAGED");
  } finally {
    target.close();
    source.close();
  }
});

it("缓存按候选隔离，磁盘损坏、页超额或写入失败时沿认证内容地址继续下载", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "tau-join-pages-"));
  const good = Uint8Array.of(3, 4),
    hash = bytesHash(good),
    name = `root/checkpoint-parts/${hash}.bin`;
  const firstPath = join(root, "first"),
    first = desktopReplicaJoinPages(firstPath),
    second = desktopReplicaJoinPages(join(root, "second"));
  const requests: string[] = [];
  const fetch = async (key: string) => {
    requests.push(key);
    return good;
  };
  const cached = cachedReplicaJoinRead(fetch, first);
  try {
    await cached(name);
    const reused = await cachedReplicaJoinRead(async () => {
      throw Error("offline");
    }, desktopReplicaJoinPages(firstPath))(name);
    expect(Array.from(reused ?? [])).toEqual([3, 4]);
    expect(await cachedReplicaJoinRead(fetch, second)(name)).toEqual(good);
    expect(requests).toEqual([name, name]);
    await fs.writeFile(join(firstPath, hash), Uint8Array.of(9, 8));
    const rename = vi
      .spyOn(fs, "rename")
      .mockRejectedValueOnce(Object.assign(Error("no space"), { code: "ENOSPC" }));
    try {
      expect(await cached(name)).toEqual(good);
    } finally {
      rename.mockRestore();
    }
    expect(await cached(name)).toEqual(good);
    expect(requests).toEqual([name, name, name, name]);
    const file = await fs.open(join(firstPath, hash), "r+");
    try {
      await file.truncate(16 * 1024 * 1024 + 1);
    } finally {
      await file.close();
    }
    expect(await cached(name)).toEqual(good);
    expect(requests).toHaveLength(5);
    await first.clear();
    expect(Array.from((await second.read(hash, good.length)) ?? [])).toEqual([3, 4]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it.runIf(process.env.TAU_DESKTOP_CANDIDATE === "1")(
  "桌面独立候选安装失败保全原文件及队列，重开接续同一基线且不发布旧事实",
  async () => {
    const directory = resolve(
      process.env.TAU_REPLICA_EVAL_ARTIFACTS ?? "../../output/replica-business",
      "desktop-candidate",
      randomUUID()
    );
    mkdirSync(directory, { recursive: true });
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
    sourceDb.exec("ALTER TABLE home_panel_layout DROP COLUMN hidden");
    const previous = await ReplicaStore.open(
      new ReplicaDriver({}, sourceDb),
      { source: identity.sourceId, epoch: "candidate", actor: "source" },
      policies
    );
    const relay = await startLocalReplicaRelay({ database: join(directory, "relay.db") });
    const sourceProvider = new LoopbackReplicaProvider(relay.url, relay.token);
    const oldProfile = previous.profile;
    const anchor = {
      sourceId: identity.sourceId,
      generation: "source-generation",
      epoch: "candidate",
      actor: "source",
      schemaRevision: SCHEMA_REVISION - 1,
      profileHash: oldProfile.hash,
    };
    rememberMainReplicaProfile(sourceDb, oldProfile);
    const oldSync = new AutomaticReplicaSync(previous, sourceProvider, SCHEMA_REVISION - 1, 60000);
    await oldSync.start();
    await oldSync.stop();
    previous.close({ keepDatabase: true });
    sourceDb.exec("ALTER TABLE home_panel_layout ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0");
    const profile = await compileReplicationProfile(
      readReplicationCatalog(sourceDb),
      { ...policies, ...replicaMetadataPolicies },
      async bytes => bytesHash(bytes)
    );
    rememberMainReplicaProfileStep(sourceDb, anchor, profile, SCHEMA_REVISION);
    const source = await ReplicaStore.open(
      new ReplicaDriver({}, sourceDb),
      { source: identity.sourceId, epoch: anchor.epoch, actor: anchor.actor },
      policies,
      undefined,
      undefined,
      undefined,
      {
        initialization: "resume",
        previousProfiles: [oldProfile],
        schemaHistory: async (db, profile) =>
          (await describeMainReplicaSchemaHistory(db, anchor, profile, SCHEMA_REVISION))?.bytes,
      }
    );
    const history = await describeMainReplicaSchemaHistory(
      sourceDb,
      anchor,
      source.profile,
      SCHEMA_REVISION
    );
    if (!history) throw new Error("source history missing");
    const dataScope = { schemaRevision: anchor.schemaRevision, profile: anchor.profileHash };
    const sync = new AutomaticReplicaSync(
      source,
      sourceProvider,
      SCHEMA_REVISION,
      60000,
      undefined,
      dataScope
    );
    const objectRequests: { method: string; path: string }[] = [];
    const trace = createServer((request, response) => {
      objectRequests.push({ method: request.method ?? "", path: request.url ?? "" });
      const actual = relayRequest(
        new URL(request.url ?? "/", relay.url),
        {
          method: request.method,
          headers: request.headers,
        },
        reply => {
          response.writeHead(reply.statusCode ?? 502, reply.headers);
          reply.pipe(response);
        }
      );
      actual.on("error", () => {
        response.writeHead(502);
        response.end();
      });
      request.pipe(actual);
    });
    const results: unknown[] = [];
    const temporaryPlans: string[] = [];
    const createDirectory = fs.mkdtemp;
    vi.spyOn(fs, "mkdtemp").mockImplementation(async (prefix, options) => {
      const directory = await createDirectory(prefix, options);
      temporaryPlans.push(String(directory));
      return directory;
    });
    try {
      await sync.start();
      await new Promise<void>(resolve => trace.listen(0, "127.0.0.1", resolve));
      const address = trace.address();
      if (!address || typeof address === "string") throw new Error("missing trace address");
      const provider = new LoopbackReplicaProvider(`http://127.0.0.1:${address.port}`, relay.token);
      for (const scenario of [
        "clean",
        "interrupt",
        "cancel",
        "pause",
        "legacy",
        "ack",
        "statement",
        "commit",
        "occupied",
        "concurrent",
        "replaced",
        "corrupt",
      ] as const) {
        const profileDirectory = join(directory, scenario);
        mkdirSync(profileDirectory);
        const records = new Map<string, string>();
        let loseAck = scenario === "ack";
        const registrations = new ReplicaRegistrations({
          async read(key) {
            return records.get(key);
          },
          async compare(key, expected, value) {
            if (records.get(key) !== expected) return false;
            records.set(key, value);
            if (loseAck && JSON.parse(value).phase === "active") {
              loseAck = false;
              throw new Error("ready acknowledgement lost");
            }
            return true;
          },
        });
        const base = {
          profileDirectory,
          id: `candidate-${scenario}`,
          name: "桌面配对资料",
          enrollment: {
            initialization: "join" as const,
            providerId: "fixture.bytes",
            pairing: JSON.stringify({
              format: "tau-replica-pairing",
              version: 1,
              sourceId: identity.sourceId,
              epoch: "candidate",
              profileHash: source.profile.hash,
              schemaRevision: SCHEMA_REVISION,
              dataScope,
              schemaHistory: history.hash,
            }),
          },
          registrations,
          check: () => undefined,
        };
        await expect(prepareDesktopReplicaLibrary(base)).rejects.toThrow("REPLICA_PROFILE_CHANGED");
        expect(records.size).toBe(0);
        const input = { ...base, policies: () => policies };
        const prepared = await prepareDesktopReplicaLibrary(input);
        const file = join(prepared.directory, "data.db");
        if (scenario === "legacy" || scenario === "occupied") {
          const db = new Database(file);
          db.exec("INSERT INTO home_panel_layout VALUES('original',8,7,6)");
          if (scenario === "legacy")
            db.exec(
              "INSERT INTO replica_inbox(encoding_id,payload,status)VALUES('original',x'00FF0100','received')"
            );
          db.close();
        }
        const before = readFileSync(file);
        writeFileSync(join(profileDirectory, "before.db"), before);
        const controller = new AbortController();
        let gets = 0;
        let failed = false;
        let busyRefused = false;
        const injected = scenario === "statement" || scenario === "commit";
        const realTransaction = Database.prototype.transaction;
        const fault = injected
          ? vi.spyOn(Database.prototype, "transaction").mockImplementation(function (
              this: Database.Database,
              body: (...args: unknown[]) => unknown
            ) {
              return realTransaction.call(this, (...args: unknown[]) => {
                const result = body(...args);
                if (
                  this.name === file &&
                  !failed &&
                  this.prepare("SELECT 1 FROM replica_state WHERE id='main'").get()
                ) {
                  failed = true;
                  if (scenario === "statement") throw new Error("candidate statement rejected");
                  // 在安装核验结束后制造延迟外键失败，必须由真正的最终COMMIT回滚。
                  this.exec(
                    "CREATE TABLE candidate_parent(id INTEGER PRIMARY KEY);CREATE TABLE candidate_child(id INTEGER PRIMARY KEY,parent INTEGER REFERENCES candidate_parent(id) DEFERRABLE INITIALLY DEFERRED);INSERT INTO candidate_child VALUES(1,999)"
                  );
                }
                return result;
              });
            })
          : undefined;
        const checkpointProvider = {
          list: provider.list.bind(provider),
          async get(name: string) {
            gets++;
            if (!busyRefused) {
              await expect(
                installDesktopReplicaLibrary({ ...input, checkpointProvider: provider })
              ).rejects.toThrow("REPLICA_CANDIDATE_BUSY");
              busyRefused = true;
            }
            if (
              name.includes("/checkpoint-parts/") &&
              !failed &&
              ["interrupt", "cancel", "pause", "concurrent", "replaced", "corrupt"].includes(
                scenario
              )
            ) {
              failed = true;
              if (scenario === "interrupt") throw new Error("checkpoint connection interrupted");
              if (scenario === "cancel") controller.abort(new Error("candidate cancelled"));
              if (scenario === "pause")
                await registrations.update(prepared.registration, { enabled: false });
              if (scenario === "concurrent") {
                const writer = new Database(file);
                writer.exec("INSERT INTO home_panel_layout VALUES('concurrent-input',9,8,7)");
                writer.close();
              }
              if (scenario === "replaced") {
                renameSync(file, file + ".retained");
                copyFileSync(file + ".retained", file);
              }
              if (scenario === "corrupt") {
                const original = await provider.get(name);
                if (!original) throw new Error("missing fixture checkpoint part");
                const damaged = new Uint8Array(original);
                damaged[0] ^= 255;
                return damaged;
              }
            }
            return provider.get(name);
          },
        };
        let firstError: string | undefined;
        try {
          await installDesktopReplicaLibrary({
            ...input,
            checkpointProvider,
            signal: controller.signal,
          });
        } catch (error) {
          firstError = error instanceof Error ? error.message : String(error);
        } finally {
          fault?.mockRestore();
        }
        if (scenario === "clean") expect(firstError).toBeUndefined();
        else
          expect(firstError).toMatch(
            {
              interrupt: /connection interrupted/,
              cancel: /candidate cancelled/,
              pause: /PAUSED/,
              legacy: /MIGRATION_REQUIRED/,
              ack: /acknowledgement lost/,
              statement: /statement rejected/,
              commit: /FOREIGN KEY constraint failed/,
              occupied: /BOOTSTRAP_NOT_EMPTY/,
              concurrent: /BOOTSTRAP_NOT_EMPTY/,
              replaced: /DATABASE_REPLACED/,
              corrupt: /分页校验失败/,
            }[scenario]
          );
        writeFileSync(join(profileDirectory, "after-first.db"), readFileSync(file));
        if (["legacy", "occupied", "concurrent", "replaced"].includes(scenario)) {
          if (scenario === "legacy" || scenario === "occupied") expect(gets).toBe(0);
          if (scenario !== "concurrent") expect(readFileSync(file).equals(before)).toBe(true);
          if (scenario === "replaced")
            expect(readFileSync(file + ".retained").equals(before)).toBe(true);
          if (scenario === "concurrent") {
            const retained = new Database(file);
            expect(retained.prepare("SELECT * FROM home_panel_layout").all()).toEqual([
              { panel_id: "concurrent-input", sort: 9, hidden: 8, update_time: 7 },
            ]);
            expect(retained.prepare("SELECT * FROM replica_state").all()).toEqual([]);
            retained.close();
          }
          results.push({
            scenario,
            gets,
            firstError,
            requested: prepared.registration,
            busyRefused,
            records: [...records],
          });
          continue;
        }
        if (firstError && scenario !== "ack") {
          const unchanged = new Database(file);
          expect(unchanged.prepare("SELECT * FROM library_identity").all()).toEqual([]);
          expect(unchanged.prepare("SELECT * FROM replica_state").all()).toEqual([]);
          expect(unchanged.prepare("SELECT * FROM replica_rows").all()).toEqual([]);
          expect(unchanged.prepare("SELECT * FROM replica_inbox").all()).toEqual([]);
          expect(
            unchanged.prepare("SELECT key FROM schema_meta WHERE key LIKE 'replica:%'").all()
          ).toEqual([]);
          unchanged.close();
        }
        if (scenario === "pause") {
          const paused = await registrations.readGeneration(base.id);
          if (!paused) throw new Error("missing paused registration");
          await registrations.update(paused, { enabled: true });
        }
        const unlink = fs.unlink;
        let failedCleanup = false;
        const cleanup =
          scenario === "statement" &&
          vi.spyOn(fs, "unlink").mockImplementation(async path => {
            if (String(path).includes("replica-join-pages-")) {
              failedCleanup = true;
              throw Object.assign(Error("cache cleanup failed"), { code: "EIO" });
            }
            return unlink(path);
          });
        const installed = await installDesktopReplicaLibrary({
          ...input,
          checkpointProvider: {
            list: provider.list.bind(provider),
            async get(name) {
              // 提交失败前所有页已经下载。重开候选重新检查清单并从磁盘恢复这些页。
              if (injected && name.includes("/checkpoint-parts/"))
                throw new Error("verified checkpoint page requested again");
              return provider.get(name);
            },
          },
        }).finally(() => {
          if (cleanup) cleanup.mockRestore();
        });
        if (scenario === "statement") expect(failedCleanup).toBe(true);
        expect(installed.registration.actor).toBe(prepared.registration.actor);
        expect(installed.registration.phase).toBe("active");
        const target = new Database(file);
        expect(
          target.prepare("SELECT * FROM home_panel_layout ORDER BY panel_id").safeIntegers().all()
        ).toEqual(sourceDb.prepare("SELECT * FROM home_panel_layout ORDER BY panel_id").all());
        for (const table of [
          "replica_events",
          "replica_outbox",
          "replica_inbox",
          "replica_capture_batches",
        ])
          expect(target.prepare(`SELECT * FROM ${table}`).all()).toEqual([]);
        expect(target.pragma("integrity_check", { simple: true })).toBe("ok");
        const path = JSON.parse(
          target
            .prepare("SELECT value FROM schema_meta WHERE key='replica:profile-path'")
            .pluck()
            .get() as string
        );
        expect(path).toMatchObject({
          generation: base.id,
          actor: installed.registration.actor,
          sourceId: identity.sourceId,
          epoch: anchor.epoch,
        });
        expect(path.steps.map((step: { profile: string }) => step.profile)).toEqual([
          oldProfile.hash,
          source.profile.hash,
        ]);
        const header = (db: Database.Database) =>
          JSON.parse(
            (db.prepare("SELECT checkpoint FROM replica_state").pluck().get() as Buffer).toString()
          );
        // 已完整下载的原基线须绑定同一份发布回执，否则重开会再次压缩并发布。
        const manifest = await provider.get(sync.dataRoot + "checkpoint.json");
        if (!manifest) throw new Error("缺少已发布检查点清单");
        expect(header(target).publicationReceipt.manifestHash).toBe(bytesHash(manifest));
        expect(header(target)).toEqual(header(sourceDb));
        target.close();
        writeFileSync(join(profileDirectory, "after-install.db"), readFileSync(file));
        let resumeGets = 0;
        const reopened = await installDesktopReplicaLibrary({
          ...input,
          checkpointProvider: {
            async get(name) {
              resumeGets++;
              return provider.get(name);
            },
          },
        });
        expect(resumeGets).toBe(0);
        expect(reopened.registration).toEqual(installed.registration);
        writeFileSync(join(profileDirectory, "after-resume.db"), readFileSync(file));
        if (scenario === "clean") {
          const database = new Database(file);
          const host = new DesktopReplicaHost(() => undefined);
          await restoreDesktopReplicaRegistration({
            name: base.name,
            database,
            generation: base.id,
            registrations,
            host,
            provider: async () => provider,
            resourceDirectory: join(prepared.directory, "resources"),
            assertCurrentSchema: () => assertCurrentMainSchema(database),
            policies: () => policies,
          });
          try {
            const managed = await host.open(base.name, database, {
              databaseName: base.name,
              connectionId: "candidate-adoption-contract",
            });
            const operations = [
              "UPDATE home_panel_layout SET sort=2048 WHERE panel_id='baseline-1'",
              "UPDATE home_panel_layout SET hidden=1 WHERE panel_id='baseline-2'",
            ];
            for (const sql of operations) managed.prepare(sql).run();
            writeFileSync(
              join(profileDirectory, "ordinary-operations.json"),
              JSON.stringify(operations)
            );
            expect(database.prepare("SELECT * FROM replica_events").all()).toHaveLength(
              operations.length
            );
          } finally {
            await host.close(base.name);
          }
          const pending = readFileSync(file);
          writeFileSync(join(profileDirectory, "pending-before-resume.db"), pending);
          await installDesktopReplicaLibrary({
            ...input,
            checkpointProvider: {
              async get() {
                throw new Error("completed baseline must not be fetched again");
              },
            },
          });
          expect(readFileSync(file).equals(pending)).toBe(true);
          writeFileSync(join(profileDirectory, "pending-after-resume.db"), readFileSync(file));
        }
        results.push({
          scenario,
          gets,
          resumeGets,
          firstError,
          requested: prepared.registration,
          installed: installed.registration,
          records: [...records],
          busyRefused,
        });
      }
      expect(objectRequests.length).toBeGreaterThan(0);
      expect(
        objectRequests.filter(request => {
          if (request.method !== "GET") return true;
          const url = new URL(request.path, "http://localhost");
          if (url.pathname.startsWith("/objects/")) return false;
          return (
            url.pathname !== "/objects" ||
            !/^tau-replica-v1\/[a-f0-9]{64}\/(schema|data\/epoch-1\/rollups\/manifests)\/$/.test(
              url.searchParams.get("prefix") ?? ""
            )
          );
        })
      ).toEqual([]);
      for (const directory of temporaryPlans) expect(existsSync(directory)).toBe(false);
      writeFileSync(
        join(directory, "summary.json"),
        JSON.stringify(
          {
            directory,
            results,
            objectRequests,
            constructionOnly: true,
            fullObjectiveComplete: false,
            temporaryPlansCleaned: temporaryPlans.length,
          },
          null,
          2
        )
      );
      writeFileSync(
        resolve(
          process.env.TAU_REPLICA_EVAL_ARTIFACTS ?? "../../output/replica-business",
          "desktop-candidate-latest.json"
        ),
        JSON.stringify({ directory })
      );
    } finally {
      vi.restoreAllMocks();
      await sync.stop();
      await new Promise<void>((resolve, reject) =>
        trace.close(error => (error ? reject(error) : resolve()))
      );
      await relay.close();
      source.close();
    }
  },
  120000
);

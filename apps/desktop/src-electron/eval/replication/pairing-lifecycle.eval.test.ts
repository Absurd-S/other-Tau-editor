// @vitest-environment node
import { expect, it, vi } from "vitest";
vi.mock("electron");
import Database from "better-sqlite3";
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  ReplicaLibraryPairings,
  completeReplicaLibraryPairing,
} from "@tau/database-replication/main/library-pairing";
import { ReplicaRegistrations } from "@tau/database-replication/registration";
import { ReplicaStore } from "@tau/database-replication/store";
import { AutomaticReplicaSync } from "@tau/database-replication/transport";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { libraryIdentityReplicationPolicy } from "@tau/db-schema/schema/main/11_content_contracts.replication.ts";
import SCHEMA_REVISION from "@tau/db-schema/schema/main-version.json";
import type { TablePolicy } from "@tau/db-schema/replication";
import { ensureMainSchema, assertCurrentMainSchema } from "../../main/modules/main-schema";
import { ContentIdentityTable } from "@tau/database-replication/main/entity-identities";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { DesktopReplicaHost } from "../../main/modules/database-replication/host";
import { restoreDesktopReplicaRegistration } from "../../main/modules/database-replication/registration";
import { LocalSecrets } from "../../main/services/local-secrets";
import { LibraryRegistry } from "../../main/services/library-storage/registry";
import { installDesktopReplicaLibrary } from "../../main/services/library-storage/replica-installation";
import { publishDesktopReplicaLibrary } from "../../main/services/library-storage/replica-publication";
import {
  startLocalReplicaRelay,
  LoopbackReplicaProvider,
} from "../../main/modules/database-replication/local-relay";

it.runIf(process.env.TAU_PAIRING_LIFECYCLE === "1")(
  "配对请求沿真实加密存储与候选发布恢复，COMMIT或确认失败不重装基线或回退新输入",
  async () => {
    const directory = resolve("../../output/replica-business/pairing-lifecycle", randomUUID());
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
    const source = await ReplicaStore.open(
      new ReplicaDriver({}, sourceDb),
      { source: identity.sourceId, epoch: "pairing-product", actor: "source" },
      policies
    );
    const relay = await startLocalReplicaRelay({ database: join(directory, "relay.db") });
    const provider = new LoopbackReplicaProvider(relay.url, relay.token);
    const sync = new AutomaticReplicaSync(source, provider, SCHEMA_REVISION, 60000);
    const reports: unknown[] = [];
    try {
      await sync.start();
      for (const scenario of [
        "installed-ack",
        "published-ack",
        "complete-ack",
        "installed-commit",
        "adopt-fail",
        "retained",
      ]) {
        const root = join(directory, scenario);
        mkdirSync(root);
        const profile = join(root, "profile"),
          parent = join(root, "libraries");
        mkdirSync(profile);
        mkdirSync(parent);
        mkdirSync(join(root, "legacy"));
        const key = randomBytes(32);
        writeFileSync(join(root, "fixture-key.bin"), key, { mode: 0o600 });
        const secretsDb = new Database(join(root, "local.sqlite"));
        secretsDb.pragma("foreign_keys=ON");
        const secrets = new LocalSecrets(
          () => secretsDb,
          () => ({
            encrypt(value) {
              const iv = randomBytes(12),
                cipher = createCipheriv("aes-256-gcm", key, iv);
              const data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
              return Buffer.concat([iv, cipher.getAuthTag(), data]);
            },
            decrypt(value) {
              const decipher = createDecipheriv("aes-256-gcm", key, value.subarray(0, 12));
              decipher.setAuthTag(value.subarray(12, 28));
              return Buffer.concat([
                decipher.update(value.subarray(28)),
                decipher.final(),
              ]).toString("utf8");
            },
          })
        );
        let fault = false;
        const port = {
          read: async (key: string) => secrets.get("@tau/replica", "host", key),
          compare: async (key: string, expected: string | undefined, value: string) => {
            const next = JSON.parse(value) as { format?: string; phase?: string };
            const phase = next.format === "tau-replica-library-pairing" ? next.phase : undefined;
            if (!fault && scenario === "installed-commit" && phase === "installed") {
              fault = true;
              secretsDb.exec(
                "CREATE TABLE commit_parent(id INTEGER PRIMARY KEY);CREATE TABLE commit_child(id INTEGER PRIMARY KEY,parent INTEGER REFERENCES commit_parent(id) DEFERRABLE INITIALLY DEFERRED);CREATE TEMP TRIGGER fail_pairing_commit AFTER INSERT ON secrets BEGIN INSERT INTO commit_child VALUES(1,999);END"
              );
              try {
                return secrets.compare("@tau/replica", "host", key, expected, value);
              } finally {
                secretsDb.exec("DROP TRIGGER fail_pairing_commit");
              }
            }
            const applied = secrets.compare("@tau/replica", "host", key, expected, value);
            if (applied && !fault && scenario === `${phase}-ack`) {
              fault = true;
              throw new Error("durable acknowledgement lost");
            }
            return applied;
          },
        };
        const pairings = new ReplicaLibraryPairings(port),
          registrations = new ReplicaRegistrations(port);
        const request = {
          id: `pair-${scenario}`,
          name: "paired.db",
          parent,
          providerId: "fixture.bytes",
          pairing: JSON.stringify({
            format: "tau-replica-pairing",
            version: 1,
            sourceId: identity.sourceId,
            epoch: "pairing-product",
            profileHash: source.profile.hash,
            schemaRevision: SCHEMA_REVISION,
          }),
        };
        const operation = await pairings.begin(request);
        const base = {
          profileDirectory: profile,
          id: request.id,
          name: request.name,
          enrollment: {
            initialization: "join" as const,
            providerId: request.providerId,
            pairing: request.pairing,
          },
          registrations,
          check: () => undefined,
        };
        await expect(
          installDesktopReplicaLibrary({ ...base, checkpointProvider: provider })
        ).rejects.toThrow("REPLICA_PROFILE_CHANGED");
        expect(await registrations.readGeneration(request.id)).toBeUndefined();
        const registry = new LibraryRegistry({
          profileDirectory: () => profile,
          appDirectory: () => join(root, "legacy"),
        });
        const candidate = join(profile, "replica-candidates", request.id);
        const file = join(candidate, "data.db");
        const target = join(parent, "paired/paired.db");
        let inputWritten = false,
          checkpointReads = 0,
          installs = 0,
          adoptions = 0;
        const write = async (path: string, sql: string) => {
          const db = new Database(path),
            host = new DesktopReplicaHost(() => undefined);
          try {
            await restoreDesktopReplicaRegistration({
              name: request.name,
              database: db,
              generation: request.id,
              registrations,
              host,
              resourceDirectory: root,
              assertCurrentSchema: () => assertCurrentMainSchema(db),
              policies: () => policies,
              provider: async () => {
                throw new Error("adoption must not connect to network");
              },
            });
            const managed = await host.open(request.name, db, {
              databaseName: request.name,
              connectionId: `${scenario}-ordinary`,
            });
            managed.exec(sql);
          } finally {
            await host.close(request.name);
            db.close();
          }
        };
        const ports = {
          pairings,
          id: request.id,
          check: () => undefined,
          async install() {
            installs++;
            await installDesktopReplicaLibrary({
              ...base,
              policies: () => policies,
              checkpointProvider: {
                list: (prefix: string, after?: string) => provider.list(prefix, after),
                get: async (name: string) => {
                  checkpointReads++;
                  return provider.get(name);
                },
              },
            });
            if (!inputWritten) {
              await write(
                file,
                "UPDATE home_panel_layout SET sort=2048 WHERE panel_id='baseline-1';UPDATE home_panel_layout SET hidden=1 WHERE panel_id='baseline-2'"
              );
              writeFileSync(join(candidate, "retained.bin"), Buffer.from([0, 255, 1, 0, 128]));
              writeFileSync(join(root, "before-publication.db"), readFileSync(file));
              inputWritten = true;
              if (scenario === "retained") {
                fault = true;
                await pairings.setRetained(request.id, true);
              }
            }
          },
          publish: async () =>
            publishDesktopReplicaLibrary({
              ...base,
              parent,
              registry,
              policies: () => policies,
            }),
          async adopt() {
            adoptions++;
            const db = new Database(target, { readonly: true, fileMustExist: true });
            let existing: boolean;
            try {
              existing = Boolean(
                db
                  .prepare(
                    "SELECT 1 FROM home_panel_layout WHERE panel_id='ordinary-after-publish'"
                  )
                  .get()
              );
            } finally {
              db.close();
            }
            if (!existing)
              await write(
                target,
                "INSERT INTO home_panel_layout VALUES('ordinary-after-publish',9007199254740993,0,1)"
              );
            if (!fault && scenario === "adopt-fail") {
              fault = true;
              throw new Error("adoption confirmation interrupted");
            }
          },
        };
        try {
          await expect(completeReplicaLibraryPairing(ports)).rejects.toThrow(
            scenario === "installed-commit"
              ? "FOREIGN KEY constraint failed"
              : scenario === "adopt-fail"
                ? "adoption confirmation interrupted"
                : scenario === "retained"
                  ? "REPLICA_PAIRING_CONFLICT"
                  : "durable acknowledgement lost"
          );
          const failed = await pairings.read();
          await secretsDb.backup(join(root, "local-after-failure.sqlite"));
          const reads = checkpointReads;
          if (scenario === "retained") await pairings.setRetained(request.id, false);
          const completed = await completeReplicaLibraryPairing(ports);
          expect(completed.phase).toBe("complete");
          expect(completed.request).toEqual(operation.request);
          expect(checkpointReads).toBe(reads);
          const after = readFileSync(target);
          await completeReplicaLibraryPairing(ports);
          expect(readFileSync(target).equals(after)).toBe(true);
          const db = new Database(target, { readonly: true, fileMustExist: true });
          try {
            await db.backup(join(root, "after-adoption.db"));
          } finally {
            db.close();
          }
          writeFileSync(join(root, "operation.json"), JSON.stringify(completed, null, 2));
          reports.push({
            scenario,
            request: operation.request,
            failed,
            completed,
            checkpointReads,
            installs,
            adoptions,
          });
        } finally {
          secrets.close();
        }
      }
      writeFileSync(
        join(directory, "summary.json"),
        JSON.stringify({ directory, reports, fullObjectiveComplete: false }, null, 2)
      );
      console.info(`[pairing-lifecycle] ${directory}`);
    } finally {
      await sync.stop();
      await relay.close();
      source.close();
    }
  },
  240000
);

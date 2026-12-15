// @vitest-environment node
import { it, expect } from "vitest";
import { build } from "esbuild";
import { join } from "node:path";
import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync, rmSync, copyFileSync } from "node:fs";
import Database from "better-sqlite3";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import {
  readMainReplicaProfilePath,
  recoverMainReplicaProfilePath,
  rememberMainReplicaProfile,
} from "@tau/database-replication/main/profile-material";
import { ReplicaStore } from "@tau/database-replication/store";
import type { ReplicaDiagnosticEvent } from "@tau/database-replication/diagnostics";
import { requireMainReplicationPolicies } from "@tau/db-schema/main-replication";
import initCounts from "@tau/db-schema/src/operation-counts/initialize.sql?raw";
import { bootstrapCalendarRecords } from "../../main/modules/main-calendar-records";
import main from "@tau/db-schema/schema/main.sql?raw";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { desktopReplicaCodecs } from "../../main/modules/database-replication/codecs";
import { desktopMainReplicaStoreOptions } from "../../main/modules/database-replication/main-storage";
import {
  runReplicaUpgrade,
  type UpgradeJob,
} from "../../main/modules/database-replication/upgrade";
import { assertCurrentMainSchema, ensureMainSchema } from "../../main/modules/main-schema";

async function seed(file: string, rows: number, events: number) {
  const driver = new ReplicaDriver({}, file);
  const db = driver.db;
  db.exec(main.replace("markdown_images TEXT,", ""));
  db.exec(
    "INSERT INTO library_identity VALUES(1,'upgrade-source','base',NULL,1);INSERT INTO schema_meta VALUES('main_schema_version','56',1)"
  );
  db.exec(initCounts);
  db.transaction(() => bootstrapCalendarRecords(db, true))();
  const insert = db.prepare("INSERT INTO home_panel_layout VALUES(?,?,0,1)");
  db.transaction(() => {
    for (let i = 0; i < rows; i++) insert.run(String(i), i);
  })();
  const policies = { ...requireMainReplicationPolicies(readReplicationCatalog(db)) };
  const learning = policies.vibe_learning_resources;
  const refs = { ...learning.jsonReferences };
  delete refs.markdown_images;
  policies.vibe_learning_resources = { ...learning, jsonReferences: refs };
  const configuration = { source: "upgrade-source", epoch: "old-epoch", actor: "original-actor" };
  const store = await ReplicaStore.open(
    driver,
    configuration,
    policies,
    undefined,
    undefined,
    desktopReplicaCodecs,
    desktopMainReplicaStoreOptions(policies)
  );
  rememberMainReplicaProfile(db, store.profile);
  for (let i = 0; i < events; i++)
    store.write(db =>
      db.prepare("UPDATE home_panel_layout SET sort=sort+1 WHERE panel_id=?").run(String(i % rows))
    );
  db.exec(
    "INSERT OR REPLACE INTO replica_capture_state VALUES('main','{}',(SELECT schema_version FROM pragma_schema_version))"
  );
  const profileHash = store.profile.hash;
  store.close();
  return {
    format: "tau-replica-registration",
    version: 1,
    sourceId: configuration.source,
    epoch: configuration.epoch,
    actor: configuration.actor,
    generation: "upgrade-generation",
    profileHash,
    schemaRevision: 56,
    providerId: "test",
    initialization: "create",
    phase: "active",
    enabled: true,
    intentId: "upgrade",
  } as const;
}

async function upgradeWorkers(onTestFinished: (cleanup: () => void) => void) {
  const root = join(__dirname, "../../../output");
  mkdirSync(root, { recursive: true });
  const directory = mkdtempSync(join(root, "upgrade-"));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  await build({
    entryPoints: {
      background: join(__dirname, "../../main/modules/database-replication/background-plan.ts"),
      "replica-activation-worker": join(
        __dirname,
        "../../main/workers/replica-activation.worker.ts"
      ),
      runner: join(__dirname, "../../main/modules/database-replication/activation-worker.ts"),
    },
    outdir: directory,
    platform: "node",
    bundle: true,
    format: "cjs",
    external: ["better-sqlite3", "electron", "electron-log", "sqlite-vec"],
    loader: { ".sql": "text" },
    logOverride: { "empty-import-meta": "silent" },
  });
  const { runActivationWorker } = createRequire(import.meta.url)(
    join(directory, "runner.js")
  ) as typeof import("../../main/modules/database-replication/activation-worker");
  const { desktopBackgroundPlan } = createRequire(import.meta.url)(
    join(directory, "background.js")
  ) as typeof import("../../main/modules/database-replication/background-plan");
  return { directory, runActivationWorker, desktopBackgroundPlan };
}

it("副本通过后登记失效、源库并发变化或取消都不能安装过期规则，原事件可继续升级", async ({
  onTestFinished,
}) => {
  const { directory, runActivationWorker } = await upgradeWorkers(onTestFinished);
  const file = join(directory, "source.db");
  const registration = await seed(file, 16, 3);
  const db = new Database(file);
  try {
    const frames = () => db.prepare("SELECT id,payload FROM replica_events ORDER BY id").all();
    const original = frames();
    const hash = () => db.prepare("SELECT profile_hash FROM replica_state").pluck().get();
    const run = (
      name: string,
      confirm: Parameters<typeof runActivationWorker>[4],
      signal?: AbortSignal
    ) =>
      runActivationWorker(
        {
          kind: "upgrade",
          file,
          snapshot: join(directory, name + ".db"),
          registration,
          originalProfile: registration.profileHash,
        },
        signal,
        undefined,
        undefined,
        confirm
      );
    await expect(
      run("registration", async () => {
        throw new Error("registration changed");
      })
    ).rejects.toThrow("registration changed");
    expect(hash()).toBe(registration.profileHash);
    await expect(
      run("concurrent", async step => {
        if (step === "migrate") db.exec("INSERT INTO schema_meta VALUES('concurrent','saved',2)");
      })
    ).rejects.toThrow("REPLICA_UPGRADE_STALE");
    expect(
      db.prepare("SELECT value FROM schema_meta WHERE key='main_schema_version'").pluck().get()
    ).toBe("56");
    const controller = new AbortController();
    await expect(
      run(
        "cancelled",
        async step => {
          if (step === "commit") controller.abort();
        },
        controller.signal
      )
    ).rejects.toThrow(/abort|CANCELLED/i);
    expect(hash()).toBe(registration.profileHash);
    expect(frames()).toEqual(original);
    assertCurrentMainSchema(db);
    expect(readMainReplicaProfilePath(db, registration).steps.at(-1)?.profile).not.toBe(
      registration.profileHash
    );
    await run("retry", async () => undefined);
    assertCurrentMainSchema(db);
    expect(hash()).not.toBe(registration.profileHash);
    expect(db.prepare("SELECT value FROM schema_meta WHERE key='concurrent'").pluck().get()).toBe(
      "saved"
    );
    expect(frames()).toEqual(original);
  } finally {
    db.close();
  }
}, 60000);

it.runIf(process.env.TAU_UPGRADE_BENCH)(
  "对照同一份旧库的前台双重规划和后台升级，保留原身份与离线事件",
  async ({ onTestFinished }) => {
    const { directory, runActivationWorker, desktopBackgroundPlan } =
      await upgradeWorkers(onTestFinished);
    const original = join(directory, "old.db");
    const rows = Number(process.env.TAU_UPGRADE_ROWS ?? 2000);
    const events = Number(process.env.TAU_UPGRADE_EVENTS ?? 200);
    const registration = await seed(original, rows, events);
    for (const mode of ["foreground", "worker"]) {
      const file = join(directory, mode + ".db");
      copyFileSync(original, file);
      const job: UpgradeJob = {
        kind: "upgrade",
        file,
        snapshot: file + ".snapshot",
        registration,
        originalProfile: registration.profileHash,
      };
      const db = new Database(file);
      try {
        const read = () => db.prepare("SELECT id,payload FROM replica_events ORDER BY id").all();
        const frames = read();
        expect(frames.length).toBeGreaterThan(0);
        const start = performance.now();
        let last = start,
          maxGap = 0,
          count = 0,
          openingCount = 0,
          upgradeGap = 0;
        const tick = () => {
          const now = performance.now();
          maxGap = Math.max(maxGap, now - last);
          last = now;
        };
        const interval = setInterval(tick, 5);
        const stages = new Map<string, number>();
        const diagnostic = (event: ReplicaDiagnosticEvent) => {
          if (
            event.action === "prepared" ||
            (event.action === "installed" && event.persistMs !== undefined)
          )
            console.info(
              "BENCH",
              mode,
              event.role,
              event.action,
              event.durationMs,
              event.persistMs,
              event.verifyMs
            );
        };
        const driver = new ReplicaDriver({}, db);
        let verified: string | undefined;
        const confirm = async (step: string) => {
          if (step === "verified") verified = driver.stamp();
        };
        let upgraded = 0;
        try {
          if (mode === "foreground")
            await runReplicaUpgrade(db, job, {
              check: () => undefined,
              confirm,
              migrate: db => ensureMainSchema(db),
              assertSchema: () => assertCurrentMainSchema(db),
              policies: requireMainReplicationPolicies,
              diagnostic,
            });
          else
            await runActivationWorker(
              job,
              undefined,
              p => {
                count++;
                const key = p.upgrade + "." + p.stage;
                if (!stages.has(key)) stages.set(key, Math.round(performance.now() - start));
              },
              { forward: diagnostic },
              confirm
            );
          tick();
          upgraded = performance.now() - start;
          upgradeGap = maxGap;
          const policies = requireMainReplicationPolicies(readReplicationCatalog(db));
          const store = await ReplicaStore.open(
            driver,
            { source: registration.sourceId, epoch: registration.epoch, actor: registration.actor },
            policies,
            undefined,
            undefined,
            desktopReplicaCodecs,
            {
              ...desktopMainReplicaStoreOptions(policies),
              initialization: "resume",
              resolvePreviousProfiles: async (db, profile) =>
                (await recoverMainReplicaProfilePath(db, registration, profile, 57))
                  .previousProfiles,
              backgroundPlan: desktopBackgroundPlan(
                policies,
                () => undefined,
                new AbortController().signal
              ),
            }
          );
          try {
            await store.prepareOpening(
              async () => undefined,
              () => openingCount++,
              verified ? source => source.stamp() === verified : undefined
            );
          } finally {
            store.close({ keepDatabase: true });
          }
        } finally {
          tick();
          clearInterval(interval);
        }
        console.info("BENCH", mode, {
          rows,
          events,
          elapsed: Math.round(last - start),
          upgraded,
          opening: last - start - upgraded,
          maxGap,
          upgradeGap,
          count,
          openingCount,
          stages: Object.fromEntries(stages),
        });
        assertCurrentMainSchema(db);
        expect(db.prepare("SELECT actor_id,epoch,source_id FROM replica_state").get()).toEqual({
          actor_id: registration.actor,
          epoch: registration.epoch,
          source_id: registration.sourceId,
        });
        expect(read()).toEqual(frames);
        expect(
          db
            .prepare(
              "SELECT schema_cookie=(SELECT schema_version FROM pragma_schema_version) FROM replica_capture_state"
            )
            .pluck()
            .get()
        ).toBe(1n);
        expect(Number(db.prepare("SELECT sum(sort) FROM home_panel_layout").pluck().get())).toBe(
          (rows * (rows - 1)) / 2 + events
        );
      } finally {
        db.close();
      }
    }
  },
  300000
);

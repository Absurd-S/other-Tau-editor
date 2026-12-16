// @vitest-environment node
import { it, expect } from "vitest";
import { upgradeWorkers } from "./activation-worker-fixture";
import { join } from "node:path";
import { statSync, copyFileSync } from "node:fs";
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
import SCHEMA_REVISION from "@tau/db-schema/schema/main-version.json";
import { desktopIncrementalPlanner } from "../../main/modules/database-replication/incremental-plan";
import main from "@tau/db-schema/schema/main.sql?raw";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { desktopReplicaCodecs } from "../../main/modules/database-replication/codecs";
import { desktopMainReplicaStoreOptions } from "../../main/modules/database-replication/main-storage";
import {
  runReplicaUpgrade,
  type UpgradeJob,
  type UpgradeStep,
  verifiedUpgradeOpening,
} from "../../main/modules/database-replication/upgrade";
import { assertCurrentMainSchema, ensureMainSchema } from "../../main/modules/main-schema";

async function seed(file: string, rows: number, events: number, pending = false) {
  const driver = new ReplicaDriver({}, file);
  const db = driver.db;
  db.exec(main);
  db.exec(
    "DROP INDEX idx_vlr_pending_clip; ALTER TABLE vibe_learning_resources DROP COLUMN markdown_images"
  );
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
  if (pending) {
    await db.backup(file + ".sender");
    const sender = await ReplicaStore.open(
      new ReplicaDriver({}, file + ".sender"),
      configuration,
      policies,
      undefined,
      undefined,
      desktopReplicaCodecs,
      desktopMainReplicaStoreOptions(policies)
    );
    try {
      sender.write(db => db.exec("INSERT INTO home_panel_layout VALUES('incoming',7,0,1)"));
      for (const frame of sender.frames()) expect(await store.receive(frame)).toBe("known");
    } finally {
      sender.close();
    }
  }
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

it("旧库手改字段可按旧规则预演修复和升级，正式升级保留离线事件", async ({ onTestFinished }) => {
  const { directory, runActivationWorker } = await upgradeWorkers(onTestFinished);
  const file = join(directory, "source.db");
  const registration = await seed(file, 2, 1);
  const db = new Database(file);
  try {
    const read = () =>
      db.prepare("SELECT sort FROM home_panel_layout WHERE panel_id='0'").pluck().get();
    const frames = () =>
      db
        .prepare(
          "SELECT o.event_id,e.payload FROM replica_outbox o JOIN replica_events e ON e.id=o.event_id"
        )
        .all();
    const pending = frames();
    expect(pending.length).toBeGreaterThan(0);
    db.exec("UPDATE home_panel_layout SET sort=999 WHERE panel_id='0'");
    const backup = join(directory, "backup.db");
    const candidate = join(directory, "candidate.db");
    await db.backup(backup);
    copyFileSync(backup, candidate);
    let repair:
      | import("../../main/modules/database-replication/fact-repair").FactRepair
      | undefined;
    await runActivationWorker(
      { kind: "repair-preview", file: candidate, registration },
      undefined,
      undefined,
      undefined,
      undefined,
      {
        repair: plan => {
          repair = plan;
        },
      }
    );
    if (!repair) throw new Error("missing repair");
    expect(read()).toBe(999);
    const info = statSync(file, { bigint: true });
    await runActivationWorker(
      { kind: "repair-install", file, backup, device: info.dev, inode: info.ino, repair },
      undefined,
      undefined,
      undefined,
      undefined,
      { beforeRepair: async () => undefined }
    );
    expect(read()).toBe(1);
    expect(db.prepare("SELECT profile_hash FROM replica_state").pluck().get()).toBe(
      registration.profileHash
    );
    await runActivationWorker(
      {
        kind: "upgrade",
        file,
        snapshot: join(directory, "upgrade.db"),
        registration,
        originalProfile: registration.profileHash,
      },
      undefined,
      undefined,
      undefined,
      async () => undefined
    );
    assertCurrentMainSchema(db);
    expect(read()).toBe(1);
    expect(frames()).toEqual(pending);
  } finally {
    db.close();
  }
}, 60000);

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

async function openUpgraded(
  driver: ReplicaDriver,
  registration: UpgradeJob["registration"],
  workers: Awaited<ReturnType<typeof upgradeWorkers>>,
  verified: Parameters<ReplicaStore["prepareOpening"]>[2],
  progress: NonNullable<Parameters<ReplicaStore["prepareOpening"]>[1]>
) {
  const policies = requireMainReplicationPolicies(readReplicationCatalog(driver.db));
  const { signal } = new AbortController();
  const planner = desktopIncrementalPlanner(
    policies,
    signal,
    join(workers.directory, "replica-incremental-worker.js")
  );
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
        (await recoverMainReplicaProfilePath(db, registration, profile, SCHEMA_REVISION))
          .previousProfiles,
      incrementalPlanner: planner,
      onReconcileNeeded: () => undefined,
      backgroundVerification: workers.desktopBackgroundVerification(
        { getPath: () => workers.directory },
        policies,
        signal
      ),
      backgroundPlan: workers.desktopBackgroundPlan(policies, () => undefined, signal),
    }
  );
  try {
    await store.prepareOpening(async () => undefined, progress, verified);
    await store.refreshProjections();
  } finally {
    store.close({ keepDatabase: true });
    await planner.drain();
  }
}

it("升级只沿用原连接已完成的回放，待收事件仍在开库时应用，外部写入使证明失效", async ({
  onTestFinished,
}) => {
  const workers = await upgradeWorkers(onTestFinished);
  for (const mode of ["settled", "pending", "changed", "orphan"]) {
    const file = join(workers.directory, mode + ".db");
    const registration = await seed(file, 16, 3, mode === "pending");
    const driver = new ReplicaDriver({}, file);
    const { db } = driver;
    try {
      if (mode === "orphan") {
        db.pragma("foreign_keys = OFF");
        db.exec("INSERT INTO replica_outbox VALUES('missing-event')");
        db.pragma("foreign_keys = ON");
      }
      let verified: ReturnType<typeof verifiedUpgradeOpening> | undefined;
      const stages = new Set<string>();
      await workers.runActivationWorker(
        {
          kind: "upgrade",
          file,
          snapshot: file + ".snapshot",
          registration,
          originalProfile: registration.profileHash,
        },
        undefined,
        p => stages.add(p.upgrade + "." + p.stage),
        undefined,
        async step => {
          if (typeof step === "object") verified = verifiedUpgradeOpening(driver, step.verified);
        }
      );
      const incoming = () =>
        db.prepare("SELECT sort FROM home_panel_layout WHERE panel_id='incoming'").pluck().get();
      expect(incoming()).toBeUndefined();
      if (mode === "orphan") {
        await expect(
          openUpgraded(driver, registration, workers, verified, () => undefined)
        ).rejects.toThrow(/外键核验/);
        continue;
      }
      if (mode === "changed") {
        const writer = new Database(file);
        try {
          writer.exec("UPDATE home_panel_layout SET sort=99 WHERE panel_id='0'");
        } finally {
          writer.close();
        }
        await expect(
          openUpgraded(driver, registration, workers, verified, () => undefined)
        ).rejects.toThrow(/未进入复制事务/);
        expect(
          db.prepare("SELECT sort FROM home_panel_layout WHERE panel_id='0'").pluck().get()
        ).toBe(99n);
        continue;
      }
      await openUpgraded(driver, registration, workers, verified, p =>
        stages.add("opening." + p.stage)
      );
      if (mode === "pending") {
        expect(incoming()).toBe(7n);
      } else {
        expect(stages.has("preflight.verifying-facts")).toBe(true);
        expect(stages.has("install.verifying-facts")).toBe(false);
        expect(stages.has("opening.scanning")).toBe(false);
        expect(stages.has("opening.applying")).toBe(false);
        expect(db.prepare("SELECT sum(sort) FROM home_panel_layout").pluck().get()).toBe(123n);
      }
    } finally {
      driver.close();
    }
  }
}, 60000);

it.runIf(process.env.TAU_UPGRADE_BENCH)(
  "对照同一份旧库的前台双重规划和后台升级，保留原身份与离线事件",
  async ({ onTestFinished }) => {
    const workers = await upgradeWorkers(onTestFinished);
    const { directory, runActivationWorker } = workers;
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
        let verified: ReturnType<typeof verifiedUpgradeOpening> | undefined;
        const confirm = async (step: UpgradeStep) => {
          if (typeof step === "object") verified = verifiedUpgradeOpening(driver, step.verified);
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
          await openUpgraded(driver, registration, workers, verified, () => openingCount++);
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

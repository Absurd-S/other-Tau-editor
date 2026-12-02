// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
vi.mock("electron");
import Database from "better-sqlite3";
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { canonicalJson } from "@tau/db-schema/replication";
import {
  ReplicaRegistrations,
  replicaRegistrationKey,
} from "@tau/database-replication/registration";
import { LocalSecrets } from "../../main/services/local-secrets";

const stores: LocalSecrets[] = [],
  directories: string[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});
const workspace = "@tau/replica",
  owner = "host";
const library = {
  sourceId: "library",
  generation: "local-library",
  profileHash: "a".repeat(64),
  schemaRevision: 37,
  hasReplicaMaterial: false,
};
const request = { providerId: "test.storage", initialization: "create" as const };
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "tau-registration-")),
    file = join(directory, "local.sqlite"),
    key = randomBytes(32);
  directories.push(directory);
  let unavailable = false;
  const cipher = () => {
    if (unavailable) throw new Error("fixture system key unavailable");
    return {
      encrypt(value: string) {
        const iv = randomBytes(12),
          cipher = createCipheriv("aes-256-gcm", key, iv);
        const bytes = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
        return Buffer.concat([iv, cipher.getAuthTag(), bytes]);
      },
      decrypt(value: Buffer) {
        const cipher = createDecipheriv("aes-256-gcm", key, value.subarray(0, 12));
        cipher.setAuthTag(value.subarray(12, 28));
        return Buffer.concat([cipher.update(value.subarray(28)), cipher.final()]).toString("utf8");
      },
    };
  };
  const open = () => {
    let db!: Database.Database;
    const store = new LocalSecrets(() => {
      db = new Database(file);
      db.pragma("foreign_keys=ON");
      return db;
    }, cipher);
    stores.push(store);
    const registrations = new ReplicaRegistrations({
      read: async key => store.get(workspace, owner, key),
      compare: async (key, expected, value) =>
        store.compare(workspace, owner, key, expected, value),
    });
    return { store, registrations, database: () => db };
  };
  return {
    open,
    unavailable: (value: boolean) => {
      unavailable = value;
    },
  };
}

it("并发登记只保留一份actor，重开保留启停意图且迟到恢复不能覆盖新的暂停", async () => {
  const f = fixture(),
    left = f.open(),
    right = f.open();
  left.store.set("data.db", "existing.plugin", "token", "fixture-only-value");
  expect(left.store.summary("data.db")).toEqual([{ pluginId: "existing.plugin", count: 1 }]);
  const oldSecret = left
    .database()
    .prepare("SELECT value FROM secrets WHERE workspace='data.db'")
    .pluck()
    .get();
  const [a, b] = await Promise.all([
    left.registrations.request(library, request),
    right.registrations.request(library, request),
  ]);
  expect(a).toEqual(b);
  expect(a.phase).toBe("requested");
  const active = await left.registrations.update(a, { phase: "active" });
  const paused = await left.registrations.update(active, { enabled: false });
  const resumed = await right.registrations.update(paused, { enabled: true });
  const pausedAgain = await left.registrations.update(resumed, { enabled: false });
  await expect(right.registrations.update(paused, { enabled: true })).rejects.toThrow(
    "REPLICA_REGISTRATION_CONFLICT"
  );
  expect(await right.registrations.update(a, { phase: "active" })).toEqual(pausedAgain);
  expect(
    left.database().prepare("SELECT value FROM secrets WHERE workspace='data.db'").pluck().get()
  ).toEqual(oldSecret);
  const ciphertext = left
    .database()
    .prepare("SELECT value FROM secrets WHERE workspace=?")
    .pluck()
    .get(workspace) as Buffer;
  expect(ciphertext.includes(Buffer.from(a.actor))).toBe(false);
  left.store.close();
  right.store.close();
  const reopened = f.open();
  expect(await reopened.registrations.read(library)).toEqual(pausedAgain);
  expect(reopened.store.get("data.db", "existing.plugin", "token")).toBe("fixture-only-value");
  const retry = await reopened.registrations.request(
    { ...library, hasReplicaMaterial: true },
    request
  );
  expect(retry.actor).toBe(a.actor);
  expect(retry.epoch).toBe(a.epoch);
  expect(retry.enabled).toBe(false);
});

it("登记确认语句或实际COMMIT失败时保留原密文和意图，重开沿同一身份完成确认", async () => {
  const f = fixture(),
    first = f.open(),
    registration = await first.registrations.request(library, request);
  const db = first.database(),
    key = replicaRegistrationKey(library);
  const bytes = () =>
    db.prepare("SELECT value FROM secrets WHERE workspace=? AND key=?").pluck().get(workspace, key);
  const original = bytes();
  db.exec(
    "CREATE TRIGGER fail_registration BEFORE INSERT ON secrets BEGIN SELECT RAISE(ABORT,'registration statement fault');END"
  );
  await expect(first.registrations.update(registration, { phase: "active" })).rejects.toThrow(
    "registration statement fault"
  );
  expect(bytes()).toEqual(original);
  expect(await first.registrations.read(library)).toEqual(registration);
  db.exec("DROP TRIGGER fail_registration");
  db.exec("CREATE TABLE original_secret(value BLOB)");
  db.prepare("INSERT INTO original_secret VALUES(?)").run(original);
  db.exec(
    "CREATE TRIGGER rewrite_registration AFTER INSERT ON secrets BEGIN UPDATE secrets SET value=(SELECT value FROM original_secret);END"
  );
  await expect(first.registrations.update(registration, { phase: "active" })).rejects.toThrow(
    "安全存储写入核验失败"
  );
  expect(bytes()).toEqual(original);
  db.exec(
    "DROP TRIGGER rewrite_registration;CREATE TABLE guard_parent(id INTEGER PRIMARY KEY);CREATE TABLE commit_guard(id INTEGER PRIMARY KEY,parent_id INTEGER REFERENCES guard_parent(id) DEFERRABLE INITIALLY DEFERRED);CREATE TRIGGER fail_registration_commit AFTER INSERT ON secrets BEGIN INSERT INTO commit_guard VALUES(1,99);END"
  );
  await expect(first.registrations.update(registration, { phase: "active" })).rejects.toMatchObject(
    { code: "SQLITE_CONSTRAINT_FOREIGNKEY" }
  );
  expect(bytes()).toEqual(original);
  expect(db.prepare("SELECT * FROM commit_guard").all()).toEqual([]);
  db.exec("DROP TRIGGER fail_registration_commit");
  first.store.close();
  const restored = f.open();
  expect(await restored.registrations.read(library)).toEqual(registration);
  const active = await restored.registrations.update(registration, { phase: "active" });
  expect(active.actor).toBe(registration.actor);
  expect(active.epoch).toBe(registration.epoch);
  expect(active.phase).toBe("active");
  await expect(restored.registrations.request(library, request)).rejects.toThrow(
    "REPLICA_REGISTRATION_MIGRATION_REQUIRED"
  );
  expect(await restored.registrations.read(library)).toEqual(active);
});

it("不可解密、损坏或结构不匹配的登记与无登记旧日志都拒绝重新分配身份", async () => {
  const f = fixture(),
    current = f.open(),
    registration = await current.registrations.request(library, request);
  const db = current.database(),
    key = replicaRegistrationKey(library);
  const bytes = () => db.prepare("SELECT value FROM secrets ORDER BY workspace,plugin,key").all();
  const original = bytes();
  f.unavailable(true);
  await expect(current.registrations.request(library, request)).rejects.toThrow(
    "fixture system key unavailable"
  );
  expect(bytes()).toEqual(original);
  f.unavailable(false);
  await expect(
    current.registrations.request({ ...library, profileHash: "b".repeat(64) }, request)
  ).rejects.toThrow("REPLICA_REGISTRATION_MIGRATION_REQUIRED");
  await expect(
    current.registrations.request(
      { ...library, generation: "copied-library", hasReplicaMaterial: true },
      request
    )
  ).rejects.toThrow("REPLICA_REGISTRATION_MIGRATION_REQUIRED");
  expect(bytes()).toEqual(original);
  current.store.set(
    workspace,
    owner,
    key,
    canonicalJson({ ...registration, credential: "unexpected-field" })
  );
  const corrupt = bytes();
  await expect(current.registrations.read(library)).rejects.toThrow("REPLICA_REGISTRATION_CORRUPT");
  await expect(current.registrations.request(library, request)).rejects.toThrow(
    "REPLICA_REGISTRATION_CORRUPT"
  );
  expect(bytes()).toEqual(corrupt);
});

it.runIf(process.env.TAU_REPLICA_REGISTRATION_STRESS === "1")(
  "多进程登记竞争、提交后丢确认与事务中崩溃后保留同一身份和准确暂停意图",
  async () => {
    const directory = resolve("../../output/replica-business/registration", randomUUID());
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "fixture-key.bin"), randomBytes(32), { mode: 0o600 });
    const executable = join(directory, "process.cjs"),
      require = createRequire(import.meta.url),
      { build } = await import("esbuild");
    await build({
      entryPoints: [resolve(__dirname, "registration-process.ts")],
      outfile: executable,
      bundle: true,
      platform: "node",
      format: "cjs",
      plugins: [
        {
          name: "registration-boundaries",
          setup(builder) {
            builder.onResolve({ filter: /^better-sqlite3$/ }, () => ({
              path: require.resolve("better-sqlite3"),
              external: true,
            }));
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
    const run = (operation: string, expectedExit = 0) =>
      new Promise<string>((resolve, reject) => {
        const child = spawn(process.execPath, [executable, directory, operation], {
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 30_000,
          killSignal: "SIGKILL",
        });
        let stdout = "",
          stderr = "";
        child.stdout.on("data", bytes => {
          stdout += bytes;
        });
        child.stderr.on("data", bytes => {
          stderr += bytes;
        });
        child.on("error", reject);
        child.on("close", code => {
          if (code === expectedExit) resolve(stdout);
          else reject(new Error(`registration ${operation} exit ${code}: ${stderr}`));
        });
      });
    const snapshot = (name: string) => {
      const db = new Database(join(directory, "local.sqlite"), { readonly: true });
      try {
        db.exec(`VACUUM INTO '${join(directory, name).replaceAll("'", "''")}'`);
        expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
        return db
          .prepare<[], { workspace: string; plugin: string; key: string; value: Buffer }>(
            "SELECT workspace,plugin,key,value FROM secrets ORDER BY workspace,plugin,key"
          )
          .all();
      } finally {
        db.close();
      }
    };
    await run("prepare");
    const original = snapshot("original.sqlite");
    await run("create-lost-ack", 98);
    const createdBytes = snapshot("created.sqlite");
    const concurrent = await Promise.all(Array.from({ length: 8 }, () => run("request")));
    const records = concurrent.map(value => JSON.parse(value));
    for (const record of records) expect(record).toEqual(records[0]);
    expect(snapshot("concurrent.sqlite")).toEqual(createdBytes);
    expect(createdBytes.filter(row => row.workspace === "data.db")).toEqual(original);
    const active = JSON.parse(await run("activate"));
    expect(active.actor).toBe(records[0].actor);
    expect(active.phase).toBe("active");
    await run("pause-lost-ack", 98);
    const pausedBytes = snapshot("paused.sqlite"),
      paused = JSON.parse(await run("request"));
    expect(paused.actor).toBe(active.actor);
    expect(paused.enabled).toBe(false);
    await run("resume-crash", 99);
    expect(snapshot("recovered.sqlite")).toEqual(pausedBytes);
    const recovered = JSON.parse(await run("request"));
    expect(recovered).toEqual(paused);
    writeFileSync(
      join(directory, "summary.json"),
      JSON.stringify(
        {
          directory,
          created: records[0],
          concurrent: records,
          active,
          paused,
          recovered,
          crashes: { afterCreateCommit: 98, afterPauseCommit: 98, duringResumeTransaction: 99 },
          cipher: "fixture AES-256-GCM; system key boundary substituted",
        },
        null,
        2
      )
    );
    console.info(`[replica-registration] ${directory}`);
  },
  120_000
);

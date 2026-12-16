// @vitest-environment node
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("electron");
vi.mock("../../../modules/video-note-index-queue");
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { ReplicaStore } from "@tau/database-replication/store";
import { ReplicaRegistrations } from "@tau/database-replication/registration";
import { encodeReplicaSchemaHistory } from "@tau/database-replication/schema-history";
import { AutomaticReplicaSync, schemaHistoryObjectName } from "@tau/database-replication/transport";
import { libraryIdentityReplicationPolicy } from "@tau/db-schema/schema/main/11_content_contracts.replication";
import schemaRevision from "@tau/db-schema/schema/main-version.json";
import { compileReplicationProfile, type TablePolicy } from "@tau/db-schema/replication";
import { ReplicaDriver } from "../../../modules/database-replication/driver";
import { assertCurrentMainSchema, ensureMainSchema } from "../../../modules/main-schema";
import { ContentIdentityTable } from "@tau/database-replication/main/entity-identities";
import { DesktopReplicaHost } from "../../../modules/database-replication/host";
import { restoreDesktopReplicaRegistration } from "../../../modules/database-replication/registration";
import { LibraryRegistry } from "../registry";
import { prepareDesktopReplicaLibrary } from "../replica-creation";
import { installDesktopReplicaLibrary } from "../replica-installation";
import { publishDesktopReplicaLibrary } from "../replica-publication";
import { withLibraryDatabaseSnapshot } from "../database-files";

let root: string;
let fixture: Awaited<ReturnType<typeof setup>>;
const hash = async (file: string) =>
  createHash("sha256")
    .update(await fs.readFile(file))
    .digest("hex");
function registry(profile: string) {
  return new LibraryRegistry({
    profileDirectory: () => profile,
    appDirectory: () => path.join(root, "legacy"),
  });
}
async function writeLocal(
  filename: string,
  input: Pick<
    Parameters<typeof restoreDesktopReplicaRegistration>[0],
    "name" | "registrations" | "policies"
  > & { readonly id: string },
  operations: readonly string[]
) {
  const host = new DesktopReplicaHost(() => undefined),
    db = new Database(filename);
  await restoreDesktopReplicaRegistration({
    name: input.name,
    database: db,
    generation: input.id,
    registrations: input.registrations,
    host,
    provider: async () => {
      throw new Error("publication must not open network");
    },
    resourceDirectory: path.join(path.dirname(filename), "resources"),
    assertCurrentSchema: () => assertCurrentMainSchema(db),
    policies: input.policies,
  });
  try {
    const managed = await host.open(input.name, db, {
      databaseName: input.name,
      connectionId: "publication-contract",
    });
    for (const sql of operations) managed.prepare(sql).run();
  } finally {
    await host.close(input.name);
  }
}
async function setup(revision = schemaRevision) {
  const profileDirectory = path.join(root, "profile"),
    parent = path.join(root, "selected");
  await fs.mkdir(profileDirectory);
  const source = new Database(":memory:");
  ensureMainSchema(source);
  const identity = ContentIdentityTable.establishBaseline(source);
  source.exec("INSERT INTO home_panel_layout VALUES('left',3,0,1),('right',7,0,1)");
  const policies: Record<string, TablePolicy> = Object.fromEntries(
    readReplicationCatalog(source).map(table => [table.name, { scope: "local" }])
  );
  policies.library_identity = libraryIdentityReplicationPolicy;
  policies.home_panel_layout = {};
  const baselineRevision = revision < schemaRevision ? revision - 1 : revision;
  let pairingProfile;
  if (revision < schemaRevision) {
    // 原基线、出码端和加入端依次移除普通索引，三者的同步规则指纹各不相同。
    source.exec("CREATE INDEX legacy_sort ON home_panel_layout(sort)");
    pairingProfile = await compileReplicationProfile(
      readReplicationCatalog(source),
      policies,
      async bytes => createHash("sha256").update(bytes).digest("hex")
    );
    source.exec("CREATE INDEX legacy_hidden ON home_panel_layout(hidden)");
  }
  const store = await ReplicaStore.open(
    new ReplicaDriver({}, source),
    { source: identity.sourceId, epoch: "publication", actor: "source" },
    policies
  );
  const objects = new Map<string, Uint8Array>();
  const checkpointProvider = {
    async list(prefix: string, after?: string) {
      return {
        names: [...objects.keys()]
          .filter(name => name.startsWith(prefix) && (!after || name > after))
          .sort(),
      };
    },
    async get(name: string) {
      return objects.get(name);
    },
  };
  try {
    const sync = new AutomaticReplicaSync(
      store,
      {
        ...checkpointProvider,
        async putImmutable(name, bytes) {
          objects.set(name, bytes);
        },
      },
      baselineRevision,
      60000
    );
    try {
      await sync.start();
    } finally {
      await sync.stop();
    }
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
    const dataScope = { schemaRevision: baselineRevision, profile: store.profile.hash };
    const history = pairingProfile
      ? await encodeReplicaSchemaHistory({
          source: identity.sourceId,
          epoch: "publication",
          steps: [
            { schemaRevision: baselineRevision, profile: store.profile },
            { schemaRevision: revision, profile: pairingProfile },
          ],
        })
      : undefined;
    if (history)
      objects.set(
        schemaHistoryObjectName(identity.sourceId, "publication", history.hash),
        history.bytes
      );
    const input = {
      profileDirectory,
      parent,
      registry: registry(profileDirectory),
      id: "candidate",
      name: "同步资料",
      enrollment: {
        initialization: "join" as const,
        providerId: "fixture.bytes",
        pairing: JSON.stringify({
          format: "tau-replica-pairing",
          version: 1,
          sourceId: identity.sourceId,
          epoch: "publication",
          profileHash: pairingProfile?.hash ?? store.profile.hash,
          schemaRevision: revision,
          ...(history ? { dataScope, schemaHistory: history.hash } : {}),
        }),
      },
      registrations,
      check: () => undefined,
      policies: () => policies,
    };
    const downloads: import("@tau/database-replication/progress").ReplicaSyncProgress[] = [];
    const prepared = await installDesktopReplicaLibrary({
      ...input,
      checkpointProvider,
      onProgress: progress => {
        if (progress.stage === "downloading") downloads.push(progress);
      },
    });
    const directory = prepared.directory,
      filename = path.join(directory, "data.db");
    await fs.mkdir(path.join(directory, "originals", "nested"), { recursive: true });
    await fs.mkdir(path.join(directory, "empty-holder"));
    await fs.writeFile(
      path.join(directory, "originals", "nested", "原件.bin"),
      Buffer.from([0, 255, 0, 128, 1])
    );
    await fs.mkdir(path.join(directory, "sessions"));
    const session = new Database(path.join(directory, "sessions", "session.db"));
    session.exec(
      "CREATE TABLE history(id INTEGER PRIMARY KEY,bytes BLOB);INSERT INTO history VALUES(1,x'00FF0100')"
    );
    session.close();
    await writeLocal(filename, input, [
      "UPDATE home_panel_layout SET sort=9 WHERE panel_id='left'",
      "UPDATE home_panel_layout SET hidden=1 WHERE panel_id='right'",
    ]);
    return {
      input,
      checkpointProvider,
      downloads,
      directory,
      filename,
      records,
      prepared,
      target: path.join(parent, "同步资料"),
      targetFile: path.join(parent, "同步资料", "同步资料.db"),
      journal: path.join(profileDirectory, "replica-publications", input.id + ".json"),
      original: await hash(filename),
      session: await hash(path.join(directory, "sessions", "session.db")),
    };
  } finally {
    store.close();
  }
}
beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tau-replica-publication-")));
});
afterEach(async () => {
  vi.restoreAllMocks();
  expect(path.dirname(root)).toBe(await fs.realpath(os.tmpdir()));
  expect(path.basename(root)).toMatch(/^tau-replica-publication-/);
  await fs.rm(root, { recursive: true, force: true });
});
async function verifyPublished() {
  expect(await hash(fixture.targetFile)).toBe(fixture.original);
  expect(await hash(path.join(fixture.target, "sessions", "session.db"))).toBe(fixture.session);
  expect(await fs.readFile(path.join(fixture.target, "originals", "nested", "原件.bin"))).toEqual(
    Buffer.from([0, 255, 0, 128, 1])
  );
  const db = new Database(fixture.targetFile, { readonly: true });
  try {
    expect(
      db.prepare("SELECT panel_id,sort,hidden FROM home_panel_layout ORDER BY panel_id").all()
    ).toEqual([
      { panel_id: "left", sort: 9, hidden: 0 },
      { panel_id: "right", sort: 7, hidden: 1 },
    ]);
    expect(db.prepare("SELECT actor_id FROM replica_state").pluck().get()).toBe(
      fixture.prepared.registration.actor
    );
    expect(db.prepare("SELECT id FROM replica_events ORDER BY sequence").pluck().all()).toEqual([
      fixture.prepared.registration.actor + "#1",
      fixture.prepared.registration.actor + "#2",
    ]);
    expect(db.prepare("SELECT count(*) FROM replica_outbox").pluck().get()).toBe(2);
  } finally {
    db.close();
  }
}

it("带旧规则见证的配对在本机升级后仍可发布，重开保留原登记和未确认增量", async () => {
  fixture = await setup(schemaRevision - 1);
  const published = await publishDesktopReplicaLibrary(fixture.input);
  expect(published.registration).toEqual(fixture.prepared.registration);
  await verifyPublished();
});

describe("独立候选的耐久发布", () => {
  beforeEach(async () => {
    fixture = await setup();
  });

  it("完整门禁先于冻结，正式发布保留固定身份、实际增量及主库外原字节", async () => {
    const last = fixture.downloads.at(-1);
    expect(last?.bytesTotal).toBeGreaterThan(0);
    expect(last?.bytesCompleted).toBe(last?.bytesTotal);
    expect(last?.completed).toBe(last?.total);
    await expect(
      publishDesktopReplicaLibrary({ ...fixture.input, policies: undefined })
    ).rejects.toThrow("REPLICA_PROFILE_PATH_INVALID");
    await expect(fs.lstat(path.join(fixture.directory, "publication.json"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    const published = await publishDesktopReplicaLibrary(fixture.input);
    expect(published.location.id).toBe(fixture.input.id);
    expect(published.registration.actor).toBe(fixture.prepared.registration.actor);
    await verifyPublished();
    await expect(
      installDesktopReplicaLibrary({
        ...fixture.input,
        checkpointProvider: fixture.checkpointProvider,
      })
    ).rejects.toThrow("CANDIDATE_PUBLISHED");
    await expect(
      publishDesktopReplicaLibrary({ ...fixture.input, parent: path.join(root, "changed") })
    ).rejects.toThrow("PUBLICATION_CHANGED");
  });

  it("磁盘不支持硬链接时仍能发布并重开同一份资料和未确认增量", async () => {
    vi.spyOn(fs, "link").mockRejectedValue(
      Object.assign(new Error("unsupported"), { code: "ENOTSUP" })
    );
    const published = await publishDesktopReplicaLibrary(fixture.input);
    const reopened = await publishDesktopReplicaLibrary(fixture.input);
    expect(reopened.location.id).toBe(published.location.id);
    await verifyPublished();
  });

  it("原候选已移除仍沿已发布库恢复，期间的新输入和未确认队列不回退", async () => {
    const first = await publishDesktopReplicaLibrary(fixture.input);
    await writeLocal(fixture.targetFile, fixture.input, [
      "UPDATE home_panel_layout SET sort=33 WHERE panel_id='left'",
    ]);
    const before = await hash(fixture.targetFile);
    await fs.rm(fixture.directory, { recursive: true });
    await expect(prepareDesktopReplicaLibrary(fixture.input)).rejects.toThrow(
      "CANDIDATE_PUBLISHED"
    );
    const result = await publishDesktopReplicaLibrary({
      ...fixture.input,
      registry: registry(fixture.input.profileDirectory),
    });
    expect(result.location).toEqual(first.location);
    expect(await hash(fixture.targetFile)).toBe(before);
    await expect(fs.lstat(fixture.filename)).rejects.toMatchObject({ code: "ENOENT" });
  });

  for (const faultAt of [
    "link",
    "marker-before",
    "marker-after",
    "registry",
    "ready-journal",
  ] as const) {
    it(`${faultAt}中断后重开接管原目标，不删除队列或初始化新库`, async () => {
      const actualLink = fs.link.bind(fs),
        actualRename = fs.rename.bind(fs);
      let failed = false;
      vi.spyOn(fs, "link").mockImplementation(async (from, to) => {
        if (
          !failed &&
          ((faultAt === "link" && to === fixture.targetFile) ||
            ((faultAt === "marker-before" || faultAt === "marker-after") &&
              to === path.join(fixture.target, "library.json")))
        ) {
          failed = true;
          if (faultAt !== "marker-before") await actualLink(from, to);
          throw new Error("publication link acknowledgement lost");
        }
        return actualLink(from, to);
      });
      vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
        if (
          !failed &&
          ((faultAt === "registry" && String(to).endsWith("library-locations.json")) ||
            (faultAt === "ready-journal" &&
              to === fixture.journal &&
              JSON.parse(await fs.readFile(from, "utf8")).phase === "ready"))
        ) {
          failed = true;
          throw new Error("publication journal unavailable");
        }
        return actualRename(from, to);
      });
      await expect(publishDesktopReplicaLibrary(fixture.input)).rejects.toThrow(
        /publication (link|journal)/
      );
      expect(failed).toBe(true);
      expect(await hash(fixture.filename)).toBe(fixture.original);
      const prior = JSON.parse(await fs.readFile(fixture.journal, "utf8"));
      vi.restoreAllMocks();
      const restored = await publishDesktopReplicaLibrary({
        ...fixture.input,
        registry: registry(fixture.input.profileDirectory),
      });
      expect(restored.location.id).toBe(fixture.input.id);
      await verifyPublished();
      if (faultAt === "ready-journal") {
        expect(restored.retainedCandidates).toContain(prior.staging);
        expect(await hash(path.join(prior.staging, "library", "同步资料.db"))).toBe(
          fixture.original
        );
      }
    });
  }

  it("目标冲突在冻结前拒绝，原件和已有用户文件均保留", async () => {
    await fs.mkdir(fixture.target, { recursive: true });
    await fs.writeFile(path.join(fixture.target, "user.txt"), "用户已有资料");
    await expect(publishDesktopReplicaLibrary(fixture.input)).rejects.toThrow(
      "PUBLICATION_CONFLICT"
    );
    expect(await fs.readFile(path.join(fixture.target, "user.txt"), "utf8")).toBe("用户已有资料");
    expect(await hash(fixture.filename)).toBe(fixture.original);
    await expect(fs.lstat(path.join(fixture.directory, "publication.json"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("暂停不冻结原候选，恢复后仍使用同一登记和未确认增量", async () => {
    const paused = await fixture.input.registrations.update(fixture.prepared.registration, {
      enabled: false,
    });
    await expect(publishDesktopReplicaLibrary(fixture.input)).rejects.toThrow("PAUSED");
    await expect(fs.lstat(path.join(fixture.directory, "publication.json"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await fixture.input.registrations.update(paused, { enabled: true });
    const result = await publishDesktopReplicaLibrary(fixture.input);
    expect(result.registration.actor).toBe(fixture.prepared.registration.actor);
    await verifyPublished();
  });

  it("目标文件已落盘时取消仍保全原队列，后继请求沿固定目标接续", async () => {
    const actual = fs.link.bind(fs),
      controller = new AbortController();
    vi.spyOn(fs, "link").mockImplementation(async (from, to) => {
      await actual(from, to);
      if (to === fixture.targetFile) controller.abort(new Error("publication cancelled"));
    });
    await expect(
      publishDesktopReplicaLibrary({ ...fixture.input, signal: controller.signal })
    ).rejects.toThrow("publication cancelled");
    expect(await hash(fixture.filename)).toBe(fixture.original);
    expect(fixture.input.registry.snapshot().libraries).toEqual([]);
    vi.restoreAllMocks();
    await publishDesktopReplicaLibrary(fixture.input);
    await verifyPublished();
  });

  it("已冻结候选拒绝另一安装请求，损坏暂存文件不会覆盖原材料或登记半成品", async () => {
    const actual = fs.link.bind(fs);
    vi.spyOn(fs, "link").mockImplementation(async (from, to) => {
      if (to === fixture.targetFile) throw new Error("publication held");
      return actual(from, to);
    });
    await expect(publishDesktopReplicaLibrary(fixture.input)).rejects.toThrow("publication held");
    vi.restoreAllMocks();
    await expect(
      installDesktopReplicaLibrary({
        ...fixture.input,
        checkpointProvider: fixture.checkpointProvider,
      })
    ).rejects.toThrow("CANDIDATE_PUBLISHED");
    const state = JSON.parse(await fs.readFile(fixture.journal, "utf8"));
    await fs.writeFile(path.join(state.staging, "library", "同步资料.db"), "损坏的独立暂存材料");
    await expect(publishDesktopReplicaLibrary(fixture.input)).rejects.toThrow(
      "PUBLICATION_DAMAGED"
    );
    expect(await hash(fixture.filename)).toBe(fixture.original);
    expect(await fs.readFile(path.join(state.staging, "library", "同步资料.db"), "utf8")).toBe(
      "损坏的独立暂存材料"
    );
    expect(fixture.input.registry.snapshot().libraries).toEqual([]);
  });

  it("异步只读核验持有校验副本直到完成，原文件字节不改写", async () => {
    const before = await hash(fixture.filename);
    const rows = await withLibraryDatabaseSnapshot(fixture.filename, async db => {
      await Promise.resolve();
      return db.prepare("SELECT panel_id FROM home_panel_layout ORDER BY panel_id").pluck().all();
    });
    expect(rows).toEqual(["left", "right"]);
    expect(await hash(fixture.filename)).toBe(before);
  });

  it("候选目录被替换成链接时拒绝发布，链接指向的原件不被写入冻结记录", async () => {
    const retained = path.join(root, "retained-source");
    await fs.rename(fixture.directory, retained);
    await fs.symlink(
      retained,
      fixture.directory,
      process.platform === "win32" ? "junction" : "dir"
    );
    await expect(publishDesktopReplicaLibrary(fixture.input)).rejects.toThrow(
      "PUBLICATION_DAMAGED"
    );
    expect(await hash(path.join(retained, "data.db"))).toBe(fixture.original);
    await expect(fs.lstat(path.join(retained, "publication.json"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
});

// @vitest-environment node
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import {
  defaultReplicaSyncConfiguration,
  readReplicaSyncConfiguration,
} from "@tau/database-replication/schedule";
import { ReplicaStore } from "@tau/database-replication/store";
import {
  AutomaticReplicaSync,
  libraryObjectRoot,
  type ReplicaObjectProvider,
} from "@tau/database-replication/transport";
import { auditMainReplicationCatalog } from "@tau/db-schema/main-replication";
import { resourceReferenceId, type ReplicaCheckpoint } from "@tau/db-schema/replication";
import schema from "@tau/db-schema/schema/main.sql?raw";
import { CHUNK_BYTES } from "@tau/db-schema/sync-protocol";
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { MobileReplicaResources } from "../../../../mobile/src/services/replica-resources";
import { desktopReplicaCodecs } from "../../main/modules/database-replication/codecs";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { ReplicaResourceFiles } from "../../main/modules/database-replication/resource-files";
import {
  nativeResourceDirectory,
  nativeResourcePort,
  prepareNativeResourceExecutable,
} from "./native-resource-port";
import { exchange } from "./fixture";
vi.mock("electron");
vi.mock("../../main/modules/video-note-index-queue");

const cleanup: (() => void | Promise<void>)[] = [];
let executable: string;
beforeAll(() => {
  const root = mkdtempSync(join(tmpdir(), "tau-download-native-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  executable =
    process.env.TAU_NATIVE_RESOURCE_EXECUTABLE ??
    prepareNativeResourceExecutable(join(root, "build.log"));
}, 120000);
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});
async function peer(path: string, actor: string, checkpoint?: ReplicaCheckpoint) {
  const db = new Database(path);
  db.exec(schema);
  db.exec(
    "INSERT INTO library_identity VALUES(1,'library','base',NULL,1);INSERT INTO schema_meta VALUES('local_generation','generation',1)"
  );
  const audit = auditMainReplicationCatalog(readReplicationCatalog(db));
  const store = await ReplicaStore.open(
    new ReplicaDriver({}, db),
    { source: "library", epoch: "epoch", actor },
    Object.fromEntries(
      readReplicationCatalog(db).map(table => [
        table.name,
        table.name === "resource_blobs" ? audit.policies[table.name] : { scope: "local" },
      ])
    ),
    checkpoint,
    undefined,
    desktopReplicaCodecs,
    { protocolEpoch: 1 }
  );
  cleanup.push(() => {
    if (db.open) store.close();
  });
  return store;
}
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("验收材料或本机原件缺失");
  return value;
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => {
    resolve = done;
  });
  return { promise, resolve };
}
async function fixture(backend: "desktop" | "mobile", count = 2, size = 100, quota = 10000) {
  const root = mkdtempSync(join(tmpdir(), `tau-download-${backend}-`));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const source = await peer(join(root, "source.db"), "source");
  const objects = new Map<string, Uint8Array>();
  const gets: string[] = [];
  const transfers: { kind: "get" | "put"; name: string }[] = [];
  let onGet: ((name: string) => void | Promise<void>) | undefined;
  const provider: ReplicaObjectProvider = {
    async get(name) {
      if (name.includes("/resources/chunks/")) {
        gets.push(name);
        transfers.push({ kind: "get", name });
        await onGet?.(name);
      }
      return objects.get(name)?.slice();
    },
    async putImmutable(name, bytes) {
      transfers.push({ kind: "put", name });
      objects.set(name, bytes.slice());
    },
    async list(prefix) {
      return { names: [...objects.keys()].filter(name => name.startsWith(prefix)).sort() };
    },
  };
  const sender = new ReplicaResourceFiles(source, join(root, "source-files"), provider);
  const references: string[] = [],
    originals: Buffer[] = [];
  for (let index = 0; index < count; index++) {
    const bytes = Buffer.alloc(size, index + 1);
    const input = join(root, `source-${index}.bin`);
    writeFileSync(input, bytes);
    references.push(await sender.importFile(input));
    originals.push(bytes);
  }
  expect(await sender.sync()).toMatchObject({ pending: 0, failed: [] });
  expect(objects.size).toBeGreaterThan(0);
  const targetRoot = join(root, "target");
  mkdirSync(targetRoot);
  const target = await peer(join(targetRoot, "main.db"), "target", source.checkpoint());
  await exchange(source, target);
  const db = target.driver.db;
  let gate = true;
  const cache =
    backend === "desktop"
      ? join(targetRoot, "files")
      : nativeResourceDirectory(targetRoot, "library");
  const native =
    backend === "mobile"
      ? nativeResourcePort(targetRoot, join(root, "native.log"), {
          test: "replica_resource_files::tests::native_resource_ports",
          environment: {},
          marker: "TAU_NATIVE_RESOURCE_REPLY:",
          executable,
        })
      : undefined;
  if (native) cleanup.push(() => native.close());
  const resources = native
    ? new MobileReplicaResources(
        {
          database: "library",
          configuration: {
            sourceId: "library",
            generation: "generation",
            epoch: "epoch",
            actor: "target",
            profileHash: target.profile.hash,
            tables: ["resource_blobs", "resource_local_files"],
          },
        },
        {
          rows: async sql => db.prepare(sql).all() as Record<string, unknown>[],
          prepareReferenceTarget: async table => target.prepareReferenceTarget(table),
        },
        provider,
        () => undefined,
        async <T>(_command: string, args: { payload: unknown }): Promise<T> => {
          const value = args.payload as {
            action: string;
            reference: string;
            chunk?: number;
            bytes?: string;
            background: boolean;
          };
          return native.request<T>({
            action:
              value.action === "readChunk"
                ? "read"
                : value.action === "installChunk"
                  ? "install"
                  : value.action,
            reference: value.reference,
            index: value.chunk,
            bytes: value.bytes,
            background: value.background,
          });
        },
        undefined,
        quota,
        () => gate
      )
    : new ReplicaResourceFiles(target, cache, provider, undefined, quota, () => gate);
  const sync = (context?: Parameters<ReplicaResourceFiles["sync"]>[2], limit = 32) =>
    resources instanceof ReplicaResourceFiles
      ? resources.sync(undefined, limit, context)
      : resources.sync(limit, context);
  const automatic = new AutomaticReplicaSync(target, provider, 1, undefined, (check, context) => {
    check();
    return sync(context);
  });
  cleanup.push(() => automatic.stop());
  gets.length = 0;
  return {
    resources,
    target,
    references,
    originals,
    gets,
    transfers,
    objects,
    db,
    cache,
    sync,
    automatic,
    gate(value: boolean) {
      gate = value;
    },
    onGet(fn?: typeof onGet) {
      onGet = fn;
    },
    async importLocal(label = "local") {
      const path = join(root, `${label}.bin`);
      writeFileSync(path, Buffer.from(`locally created backup: ${label}`));
      return new ReplicaResourceFiles(target, cache).importFile(path);
    },
  };
}

it.each(["desktop", "mobile"] as const)(
  "%s 默认只上传且收敛到idle，按需完整读取与并发请求不重复下载",
  async backend => {
    const f = await fixture(backend, 2, CHUNK_BYTES + 3, 32 * CHUNK_BYTES);
    const local = await f.importLocal();
    await f.automatic.syncNow();
    expect(f.automatic.status).toMatchObject({
      phase: "idle",
      resources: { pending: 0, failed: [] },
    });
    const localManifest = JSON.parse(
      f.db
        .prepare("SELECT manifest FROM resource_blobs WHERE id=?")
        .pluck()
        .get(resourceReferenceId(local)) as string
    );
    expect(
      f.objects.get(
        `${libraryObjectRoot("library", "epoch")}resources/chunks/${localManifest.chunks[0].sha256}.bin`
      )
    ).toEqual(Buffer.from("locally created backup: local"));
    const remoteChunkNames = f.references.map(reference => {
      const manifest = JSON.parse(
        f.db
          .prepare("SELECT manifest FROM resource_blobs WHERE id=?")
          .pluck()
          .get(resourceReferenceId(reference)) as string
      );
      return manifest.chunks.map(
        (part: { sha256: string }) =>
          `${libraryObjectRoot("library", "epoch")}resources/chunks/${part.sha256}.bin`
      ) as string[];
    });
    for (const names of remoteChunkNames)
      for (const name of names) expect(f.gets).not.toContain(name);
    expect(
      f.db
        .prepare("SELECT file_path FROM resource_local_files WHERE blob_id=?")
        .get(resourceReferenceId(local))
    ).toBeDefined();
    f.gets.length = 0;
    const path = await f.resources.resolve(required(f.references[0]));
    expect(hash(readFileSync(required(path)))).toBe(hash(required(f.originals[0])));
    expect(f.gets).toEqual(remoteChunkNames[0]);
    f.gets.length = 0;
    const paths = await Promise.all([
      f.resources.resolve(required(f.references[1])),
      f.resources.resolve(required(f.references[1])),
    ]);
    expect(paths[0]).toBe(paths[1]);
    expect(hash(readFileSync(required(paths[0])))).toBe(hash(required(f.originals[1])));
    expect(f.gets).toEqual(remoteChunkNames[1]);
  },
  60000
);

it.each(["desktop", "mobile"] as const)(
  "%s 闲时按最近访问优先，达到85%物理配额后多轮不继续下载或淘汰",
  async backend => {
    // 每个文件100字节，但分片和拼装各占一份；1000字节配额的安全水位只容纳四份。
    const f = await fixture(backend, 12, 100, 1000);
    const priority = resourceReferenceId(required(f.references[0]));
    f.db.prepare("INSERT INTO replica_resource_cache VALUES(?,9000,0)").run(priority);
    f.resources.configure("idle-prefetch");
    expect(await f.sync()).toMatchObject({ pending: 0, failed: [] });
    const manifest = JSON.parse(
      f.db.prepare("SELECT manifest FROM resource_blobs WHERE id=?").pluck().get(priority) as string
    );
    expect(f.gets[0]).toContain(manifest.chunks[0].sha256);
    const enteredRows = f.db.prepare("SELECT id,rowid AS entered FROM resource_blobs").all() as {
      id: string;
      entered: bigint;
    }[];
    const newestId = enteredRows.reduce((latest, row) =>
      row.entered > latest.entered ? row : latest
    ).id;
    const newest = JSON.parse(
      f.db.prepare("SELECT manifest FROM resource_blobs WHERE id=?").pluck().get(newestId) as string
    );
    expect(f.gets[1]).toContain(newest.chunks[0].sha256);
    expect(f.db.prepare("SELECT count(*) FROM resource_local_files").pluck().get()).toBe(4n);
    const downloads = [...f.gets];
    for (let round = 0; round < 5; round++)
      expect(await f.sync()).toMatchObject({ pending: 0, failed: [] });
    expect(f.gets).toEqual(downloads);
    expect(
      f.db.prepare("SELECT count(*) FROM replica_resource_cache WHERE evicted=1").pluck().get()
    ).toBe(0n);
    expect(f.gets.reduce((bytes, name) => bytes + required(f.objects.get(name)).length, 0)).toBe(
      400
    );
    const physicalBytes = ["blobs", "chunks"]
      .flatMap(folder =>
        readdirSync(join(f.cache, folder)).map(name => statSync(join(f.cache, folder, name)).size)
      )
      .reduce((sum, size) => sum + size, 0);
    expect(physicalBytes).toBe(800);
  },
  60000
);

it.each(["desktop", "mobile"] as const)(
  "%s 配额淘汰冷资源后后台不重下，按需恢复并保护当前读取",
  async backend => {
    const f = await fixture(backend, 3, 100, 1000);
    f.resources.configure("idle-prefetch");
    await f.sync();
    const hot = required(f.references[0]),
      cold = required(f.references[1]);
    await f.resources.resolve(hot);
    // 导入唯一原件使实际占用超额；上传完成后才允许淘汰远端已确认的冷副本。
    for (let index = 0; index < 5; index++) {
      const path = join(f.cache, `pressure-${index}`);
      writeFileSync(path, Buffer.alloc(300, index + 20));
      const files = new ReplicaResourceFiles(f.target, f.cache);
      await files.importFile(path);
    }
    await f.resources.resolve(hot);
    await f.sync();
    expect(
      f.db
        .prepare("SELECT evicted FROM replica_resource_cache WHERE blob_id=?")
        .pluck()
        .get(resourceReferenceId(cold))
    ).toBe(1n);
    f.gets.length = 0;
    await f.sync();
    expect(f.gets).toEqual([]);
    const restored = await f.resources.resolve(cold);
    expect(readFileSync(required(restored))).toEqual(f.originals[1]);
    expect(
      f.db
        .prepare("SELECT evicted FROM replica_resource_cache WHERE blob_id=?")
        .pluck()
        .get(resourceReferenceId(cold))
    ).toBe(0n);
    expect(readFileSync(required(await f.resources.resolve(hot)))).toEqual(f.originals[0]);
  },
  60000
);

it.each(["desktop", "mobile"] as const)(
  "%s 宿主门控阻止预取但本机上传照常，动态配置切换不重建同步器",
  async backend => {
    const f = await fixture(backend, 4);
    f.gate(false);
    f.resources.configure("idle-prefetch");
    const local = await f.importLocal();
    expect(await f.sync()).toMatchObject({ pending: 0, failed: [] });
    expect(f.db.prepare("SELECT count(*) FROM resource_local_files").pluck().get()).toBe(1n);
    f.gate(true);
    f.gets.length = 0;
    await f.automatic.syncNow();
    expect(f.gets).toEqual([]);
    await f.automatic.start({ foreground: false });
    f.automatic.configure({
      ...defaultReplicaSyncConfiguration,
      resourceDownloadMode: "idle-prefetch",
    });
    await vi.waitFor(() =>
      expect(f.db.prepare("SELECT count(*) FROM resource_local_files").pluck().get()).toBe(5n)
    );
    expect(await f.resources.resolve(local)).toBeDefined();
    f.automatic.configure(defaultReplicaSyncConfiguration);
    const gets = [...f.gets];
    await f.automatic.syncNow();
    expect(f.gets).toEqual(gets);
  },
  60000
);

it.each(["desktop", "mobile"] as const)(
  "%s 前台读取与宿主门控在下一分块边界抢占预取",
  async backend => {
    const f = await fixture(backend, 3, CHUNK_BYTES + 3, 32 * CHUNK_BYTES);
    f.resources.configure("idle-prefetch");
    const entered = deferred(),
      release = deferred();
    let first = true;
    f.onGet(async () => {
      if (first) {
        first = false;
        entered.resolve();
        await release.promise;
      }
    });
    const background = f.sync();
    await Promise.race([
      entered.promise,
      background.then(() => {
        throw new Error("预取在首片前已结束");
      }),
    ]);
    const requested = f.resources.resolve(required(f.references[0]));
    release.resolve();
    expect(await background).toMatchObject({ pending: 0, failed: [] });
    expect(hash(readFileSync(required(await requested)))).toBe(hash(required(f.originals[0])));
    expect(f.db.prepare("SELECT count(*) FROM resource_local_files").pluck().get()).toBe(1n);
    f.onGet();
    f.gets.length = 0;
    const enteredWrite = deferred(),
      releaseWrite = deferred();
    first = true;
    f.onGet(async () => {
      if (first) {
        first = false;
        enteredWrite.resolve();
        await releaseWrite.promise;
      }
    });
    const round = f.sync({
      configuration: { ...defaultReplicaSyncConfiguration, resourceDownloadMode: "idle-prefetch" },
      canIdlePrefetch: () => first,
    });
    await Promise.race([
      enteredWrite.promise,
      round.then(() => {
        throw new Error("预取在写入前已结束");
      }),
    ]);
    releaseWrite.resolve();
    expect(await round).toMatchObject({ pending: 0, failed: [] });
    expect(f.gets).toHaveLength(1);
  },
  60000
);

it("配置缺字段、未知字段与非法下载模式均拒绝，本机存储可直接往返完整四字段", () => {
  const missing = { autoSyncEnabled: true, pollIntervalMs: 300_000, syncOnForeground: true };
  for (const value of [
    missing,
    { ...defaultReplicaSyncConfiguration, resourceDownloadMode: "eager" },
    { ...defaultReplicaSyncConfiguration, extra: true },
  ])
    expect(() => readReplicaSyncConfiguration(value)).toThrow("REPLICA_SCHEDULE_INVALID");
  const config = {
    ...defaultReplicaSyncConfiguration,
    resourceDownloadMode: "idle-prefetch" as const,
  };
  expect(readReplicaSyncConfiguration(JSON.parse(JSON.stringify(config)))).toEqual(config);
});

it.each(["desktop", "mobile"] as const)(
  "%s 上传分页尚有待办时不预取，闲时模式仍优先发布新原件",
  async backend => {
    const f = await fixture(backend);
    await f.importLocal("first");
    await f.importLocal("second");
    f.resources.configure("idle-prefetch");
    expect(await f.sync(undefined, 1)).toMatchObject({ examined: 1, pending: 1, failed: [] });
    expect(f.db.prepare("SELECT count(*) FROM resource_local_files").pluck().get()).toBe(2n);
    f.gate(false);
    expect(await f.sync()).toMatchObject({ pending: 0, failed: [] });
    expect(f.db.prepare("SELECT count(*) FROM resource_local_files").pluck().get()).toBe(2n);
  },
  60000
);

it.each(["desktop", "mobile"] as const)(
  "%s 正在预取时切回按需模式立即让路，后续轮次零下载",
  async backend => {
    const f = await fixture(backend, 3, CHUNK_BYTES + 3, 32 * CHUNK_BYTES);
    f.resources.configure("idle-prefetch");
    f.onGet(() => f.resources.configure("on-demand"));
    expect(await f.sync()).toMatchObject({ pending: 0, failed: [] });
    expect(f.gets).toHaveLength(1);
    const reads = [...f.gets];
    for (let round = 0; round < 3; round++) await f.sync();
    expect(f.gets).toEqual(reads);
  },
  60000
);

it.each(["desktop", "mobile"] as const)(
  "%s 自动同步在预取分块间发现新写入，先排空数据库和本机上传",
  async backend => {
    const f = await fixture(backend, 2, CHUNK_BYTES + 3, 32 * CHUNK_BYTES);
    await f.automatic.start({ foreground: false });
    f.transfers.length = 0;
    let dirty = false;
    f.onGet(async () => {
      if (dirty) return;
      dirty = true;
      await f.importLocal("during-prefetch");
    });
    f.automatic.configure({
      ...defaultReplicaSyncConfiguration,
      resourceDownloadMode: "idle-prefetch",
    });
    await vi.waitFor(() => expect(dirty).toBe(true), { timeout: 10000 });
    await vi.waitFor(
      () =>
        expect(f.automatic.status).toMatchObject({
          phase: "idle",
          pendingLocal: false,
          resources: { pending: 0, failed: [] },
        }),
      { timeout: 10000 }
    );
    const reads = f.transfers.flatMap((item, index) => (item.kind === "get" ? [index] : []));
    const firstRead = required(reads[0]);
    const frame = f.transfers.findIndex(
      (item, index) => index > firstRead && item.kind === "put" && item.name.includes("/events/")
    );
    expect(frame).toBeGreaterThan(firstRead);
    expect(frame).toBeLessThan(required(reads[1]));
    const localId = f.db
      .prepare("SELECT blob_id FROM resource_local_files WHERE blob_id NOT IN (?,?)")
      .pluck()
      .get(...f.references.map(resourceReferenceId)) as string;
    const local = JSON.parse(
      f.db.prepare("SELECT manifest FROM resource_blobs WHERE id=?").pluck().get(localId) as string
    );
    expect(
      f.objects.get(
        `${libraryObjectRoot("library", "epoch")}resources/chunks/${local.chunks[0].sha256}.bin`
      )
    ).toEqual(Buffer.from("locally created backup: during-prefetch"));
  },
  60000
);

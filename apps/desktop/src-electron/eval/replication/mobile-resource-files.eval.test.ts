// @vitest-environment node
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { completeReplicaMetadataStorage } from "@tau/database-replication/metadata-maintenance";
import { replicaResourceFactSql } from "@tau/database-replication/resource-facts";
import {
  loadReplicaResourceLifecycle,
  publishReplicaResourceGcMark,
} from "@tau/database-replication/resource-gc-lifecycle";
import { inspectReplicaResourceGc } from "@tau/database-replication/resource-gc-participant";
import { ReplicaStore } from "@tau/database-replication/store";
import { libraryObjectRoot } from "@tau/database-replication/transport";
import { auditMainReplicationCatalog } from "@tau/db-schema/main-replication";
import {
  canonicalJson,
  readResourceManifest,
  resourceReferenceId,
  type TablePolicy,
} from "@tau/db-schema/replication";
import schema from "@tau/db-schema/schema/main.sql?raw";
import { CHUNK_BYTES, type ChunkManifest } from "@tau/db-schema/sync-protocol";
import Database from "better-sqlite3";
import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync,
  createReadStream,
  statfsSync,
  unlinkSync,
  copyFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { beforeAll, expect, it, vi } from "vitest";
import { desktopReplicaCodecs } from "../../main/modules/database-replication/codecs";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import {
  LoopbackReplicaProvider,
  startLocalReplicaRelay,
} from "../../main/modules/database-replication/local-relay";
import { ReplicaResourceFiles } from "../../main/modules/database-replication/resource-files";
import { nativeResourcePort, prepareNativeResourceExecutable } from "./native-resource-port";
vi.mock("electron");
vi.mock("../../main/modules/video-note-index-queue");
const hash = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
let nativeExecutable: string | undefined;
beforeAll(() => {
  if (
    ![
      "TAU_RESOURCE_GC_ROUTES",
      "TAU_MOBILE_RESOURCE_FILES_PRESSURE",
      "TAU_MOBILE_RESOURCE_CACHE",
    ].some(name => process.env[name] === "1")
  )
    return;
  nativeExecutable = process.env.TAU_NATIVE_RESOURCE_EXECUTABLE
    ? resolve(process.env.TAU_NATIVE_RESOURCE_EXECUTABLE)
    : prepareNativeResourceExecutable(
        resolve("../../output/replica-business", `resource-native-build-${randomUUID()}.log`)
      );
  if (!statSync(nativeExecutable).isFile()) throw new Error("原生验收程序不存在");
}, 120000);
function nativeFiles(directory: string, log: string) {
  if (!nativeExecutable) throw new Error("资源原生验收程序尚未准备");
  return nativeResourcePort(directory, log, {
    test: "replica_resource_files::tests::native_resource_ports",
    environment: {},
    marker: "TAU_NATIVE_RESOURCE_REPLY:",
    executable: nativeExecutable,
  });
}

for (const backend of ["desktop", "mobile"] as const)
  it.runIf(process.env.TAU_RESOURCE_GC_ROUTES === "1")(
    `${backend}正式资源读写跟随退役路径，孤立基线不回填，持有和冷重开保全原件并核验新路径后淘汰`,
    async () => {
      const { MobileReplicaResources } =
        await import("../../../../mobile/src/services/replica-resources");
      const directory = resolve(
        "../../output/replica-business/resource-routes",
        `${backend}-${randomUUID()}`
      );
      mkdirSync(join(directory, "resources"), { recursive: true });
      const db = new Database(join(directory, "main.db"));
      db.exec(schema);
      db.exec(
        "INSERT INTO library_identity VALUES(1,'library','base',NULL,1);INSERT INTO schema_meta VALUES('local_generation','generation',1)"
      );
      const catalog = readReplicationCatalog(db),
        audit = auditMainReplicationCatalog(catalog);
      db.exec(
        "CREATE TABLE gc_holders(id TEXT PRIMARY KEY NOT NULL,blob_id TEXT NOT NULL REFERENCES resource_blobs(id))"
      );
      const original = Buffer.from([0, 255, 128, 3, 7]),
        input = join(directory, "resources", "original.bin");
      writeFileSync(input, original);
      const native =
        backend === "mobile" ? nativeFiles(directory, join(directory, "native.log")) : undefined;
      let store: ReplicaStore | undefined;
      const relay = await startLocalReplicaRelay({ database: join(directory, "provider.sqlite") });
      try {
        const reference = native
          ? (await native.request<{ reference: string }>({ action: "import", reference: input }))
              .reference
          : await new ReplicaResourceFiles(
              { driver: { db }, write: body => db.transaction(() => body(db))() },
              join(directory, "files")
            ).importFile(input);
        const id = resourceReferenceId(reference),
          manifest = readResourceManifest(
            JSON.parse(
              db.prepare("SELECT manifest FROM resource_blobs WHERE id=?").pluck().get(id) as string
            ),
            bytes => hash(bytes)
          );
        const driver = new ReplicaDriver({}, db),
          configuration = { source: "library", epoch: "epoch", actor: "device" },
          policies: Record<string, TablePolicy> = {
            ...Object.fromEntries(
              catalog.map(table => [
                table.name,
                table.name === "resource_blobs" ? audit.policies[table.name] : { scope: "local" },
              ])
            ),
            gc_holders: { identity: "natural" },
          };
        store = await ReplicaStore.open(
          driver,
          configuration,
          policies,
          undefined,
          undefined,
          desktopReplicaCodecs,
          { protocolEpoch: 1 }
        );
        const checkpoint = store.checkpoint();
        db.transaction(() => completeReplicaMetadataStorage(db))();
        store.close({ keepDatabase: true });
        store = await ReplicaStore.open(
          driver,
          configuration,
          policies,
          undefined,
          undefined,
          desktopReplicaCodecs,
          { protocolEpoch: 1, initialization: "resume" }
        );
        expect(store.checkpoint()).toEqual(checkpoint);
        const provider = new LoopbackReplicaProvider(relay.url, relay.token),
          writes: string[] = [];
        let hiddenSource: string | undefined;
        const transport = {
          get: (name: string) =>
            name === hiddenSource ? Promise.resolve(undefined) : provider.get(name),
          list: provider.list.bind(provider),
          async putImmutable(name: string, bytes: Uint8Array) {
            writes.push(name);
            await provider.putImmutable(name, bytes);
          },
        };
        const current = store;
        const client = (quota = 1024 * 1024) =>
          backend === "desktop"
            ? new ReplicaResourceFiles(
                current,
                join(directory, "files"),
                transport,
                undefined,
                quota
              )
            : new MobileReplicaResources(
                {
                  database: "library",
                  configuration: {
                    sourceId: "library",
                    epoch: "epoch",
                    actor: "device",
                    generation: "generation",
                    profileHash: current.profile.hash,
                    tables: ["resource_blobs", "resource_local_files"],
                  },
                },
                {
                  rows: async sql => db.prepare(sql).all() as Record<string, unknown>[],
                  prepareReferenceTarget: async target => current.prepareReferenceTarget(target),
                },
                transport,
                () => undefined,
                async <T>(_command: string, args: { payload: unknown }): Promise<T> => {
                  if (!native) throw new Error("缺少原生端口");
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
                quota
              );
        let files = client();
        expect(await files.sync()).toMatchObject({ pending: 0, failed: [] });
        const originalManifest = db
          .prepare("SELECT manifest FROM resource_blobs WHERE id=?")
          .pluck()
          .get(id);
        const part = manifest.chunks[0];
        if (!part) throw new Error("缺少原片");
        const oldName = `${libraryObjectRoot("library", "epoch")}resources/chunks/${part.sha256}.bin`;
        // 此处只验证控制材料的传输消费者，计划不代表已通过全设备回收授权。
        const mark = Buffer.from(
          canonicalJson({
            format: "tau-replica-resource-gc",
            version: 1,
            kind: "mark",
            nonce: randomUUID(),
            scope: {
              source: "library",
              epoch: "epoch",
              profile: current.profile.hash,
              checkpoint: current.publicationCheckpointSource().header.id,
              protocolEpoch: 1,
              schemaRevision: 52,
            },
            horizon: {},
            participants: [{ actor: "device", roots: hash("retention-fixture") }],
            objects: [{ name: oldName, sha256: part.sha256, declaredBytes: part.size }],
          })
        );
        const saved = await publishReplicaResourceGcMark(
          transport,
          { source: "library", epoch: "epoch" },
          mark,
          () => undefined
        );
        const nextName = (
          await loadReplicaResourceLifecycle(transport, saved.mark.scope, () => undefined)
        ).object(part.sha256);
        const writesBefore = writes.length;
        expect(await files.sync()).toMatchObject({ pending: 0, failed: [] });
        expect(writes.length).toBe(writesBefore);
        expect(await provider.get(nextName)).toBeUndefined();
        expect(
          db
            .prepare(
              `SELECT 1 WHERE ${replicaResourceFactSql(db, "?", { requireReference: true })}`
            )
            .get(id)
        ).toBeUndefined();
        current.write(connection =>
          connection.prepare("INSERT INTO gc_holders VALUES('owner',?)").run(id)
        );
        expect(
          db
            .prepare(
              `SELECT 1 WHERE ${replicaResourceFactSql(db, "?", { requireReference: true })}`
            )
            .get(id)
        ).toBeDefined();
        db.prepare("INSERT INTO replica_resource_gc_fences VALUES(?,?)").run(
          Buffer.from(saved.id, "hex"),
          mark
        );
        expect(await files.sync()).toMatchObject({ pending: 1, failed: [] });
        if (native) await native.request({ action: "reopen" });
        files = client();
        expect(await files.sync()).toMatchObject({ pending: 1, failed: [] });
        expect(writes.length).toBe(writesBefore);
        await files.quarantineBytes(saved, () => undefined);
        const cache =
          backend === "desktop"
            ? join(directory, "files")
            : join(directory, "replica-resources", hash("library"));
        const cached = [
          join(cache, "blobs", id + ".bin"),
          join(cache, "chunks", part.sha256 + ".part"),
        ];
        for (const path of cached) renameSync(path, path + ".offline");
        hiddenSource = oldName;
        if (native) await native.request({ action: "reopen" });
        files = client();
        const releaseInspection = inspectReplicaResourceGc(current, mark, 52);
        expect(await files.prepareGcRelease(releaseInspection, () => undefined)).toBe(true);
        expect(current.resourceCollectionHeld()).toBe(true);
        for (const path of cached) renameSync(path + ".offline", path);
        hiddenSource = undefined;
        expect(await provider.get(nextName)).toEqual(Uint8Array.from(original));
        db.prepare("INSERT INTO replica_resource_gc_releases VALUES(?,'released')").run(
          Buffer.from(saved.id, "hex")
        );
        expect(await files.sync()).toMatchObject({ pending: 0, failed: [] });
        expect(writes.slice(writesBefore)).toEqual([nextName]);
        expect(await provider.get(nextName)).toEqual(Uint8Array.from(original));
        const trim = client(0);
        await provider.deleteObjects([nextName]);
        expect(await provider.get(oldName)).toEqual(Uint8Array.from(original));
        expect(await trim.trimCache()).toMatchObject({ reclaimedBytes: 0, blocked: 1 });
        expect(
          db.prepare("SELECT file_path FROM resource_local_files WHERE blob_id=?").get(id)
        ).toBeDefined();
        files = client();
        expect(await files.sync()).toMatchObject({ pending: 0, failed: [] });
        expect(await trim.trimCache()).toMatchObject({
          reclaimedBytes: original.length * 2,
          blocked: 0,
        });
        const coldWrites = writes.length;
        expect(await files.sync()).toMatchObject({ pending: 0, failed: [] });
        expect(writes.length).toBe(coldWrites);
        const restored = await files.resolve(reference);
        if (!restored) throw new Error("新路径取回失败");
        expect(readFileSync(restored)).toEqual(original);
        await provider.deleteObjects([oldName]);
        expect(await provider.get(nextName)).toEqual(Uint8Array.from(original));
        current.write(connection => connection.exec("DELETE FROM gc_holders WHERE id='owner'"));
        expect(
          db
            .prepare(
              `SELECT 1 WHERE ${replicaResourceFactSql(db, "?", { requireReference: true })}`
            )
            .get(id)
        ).toBeUndefined();
        const unheldWrites = writes.length;
        files = client();
        expect(await files.sync()).toMatchObject({ pending: 0, failed: [] });
        expect(writes.length).toBe(unheldWrites);
        current.write(connection =>
          connection.prepare("INSERT INTO gc_holders VALUES('next-owner',?)").run(id)
        );
        expect(await files.sync()).toMatchObject({ pending: 0, failed: [] });
        const packets = db
          .prepare(
            "SELECT id,actor,CAST(sequence AS TEXT) AS sequence,CAST(lamport AS TEXT) AS lamport,hex(payload) AS payload FROM replica_events ORDER BY id"
          )
          .all();
        const image = db.serialize(),
          markName = `${libraryObjectRoot("library", "epoch")}resources/gc/marks/${saved.id}.json`;
        await provider.deleteObjects([markName]);
        const repairWrites = writes.length;
        expect(await client(0).trimCache()).toMatchObject({ reclaimedBytes: 0 });
        expect(writes.slice(repairWrites)).toEqual([markName]);
        expect(await provider.get(markName)).toEqual(Uint8Array.from(mark));
        expect(db.serialize()).toEqual(image);
        expect(current.resourceCollectionHeld()).toBe(false);
        db.prepare("UPDATE replica_resource_gc_fences SET plan=x'FF' WHERE plan_hash=?").run(
          Buffer.from(saved.id, "hex")
        );
        expect(() => current.resourceCollectionHeld()).toThrow("REPLICA_RESOURCE_GC_INVALID");
        db.prepare("UPDATE replica_resource_gc_fences SET plan=? WHERE plan_hash=?").run(
          mark,
          Buffer.from(saved.id, "hex")
        );
        expect(current.resourceCollectionHeld()).toBe(false);
        expect(db.prepare("SELECT manifest FROM resource_blobs WHERE id=?").pluck().get(id)).toBe(
          originalManifest
        );
        expect(db.prepare("SELECT count(*) FROM replica_outbox").pluck().get()).toBe(3n);
        expect(readFileSync(input)).toEqual(original);
        expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
        expect(db.pragma("foreign_key_check")).toEqual([]);
        writeFileSync(
          join(directory, "expected.json"),
          canonicalJson({
            backend,
            reference,
            oldName,
            nextName,
            hash: part.sha256,
            bytes: original.length,
            mark: saved.id,
            packets,
            restored,
            passed: true,
          })
        );
        console.info(`[stage5-resource-routes] ${directory}`);
      } finally {
        await native?.close();
        if (store) store.close();
        else db.close();
        await relay.close();
      }
    },
    90000
  );

it.runIf(process.env.TAU_MOBILE_RESOURCE_FILES_PRESSURE === "1")(
  "真实资源在桌面与移动原生缓存双向HTTP传输，经迟到坏片、回滚和重开后逐字节一致",
  async () => {
    const directory = resolve("../../output/replica-business/mobile-resource-files", randomUUID());
    mkdirSync(directory, { recursive: true });
    const nativeDir = join(directory, "mobile");
    mkdirSync(join(nativeDir, "resources"), { recursive: true });
    const db = new Database(join(nativeDir, "main.db"));
    db.exec(schema);
    db.pragma("foreign_keys=ON");
    db.exec(
      "INSERT INTO library_identity VALUES(1,'library','base',NULL,1);INSERT INTO schema_meta VALUES('local_generation','generation',1)"
    );
    const desktopDb = new Database(join(directory, "desktop.db"));
    desktopDb.exec(schema);
    const catalog = readReplicationCatalog(desktopDb),
      audit = auditMainReplicationCatalog(catalog),
      policies: Record<string, TablePolicy> = Object.fromEntries(
        catalog.map(t => [
          t.name,
          t.name === "resource_blobs" ? audit.policies[t.name] : { scope: "local" },
        ])
      );
    const store = await ReplicaStore.open(
      new ReplicaDriver({}, desktopDb),
      { source: "library", epoch: "epoch", actor: "desktop" },
      policies,
      undefined,
      undefined,
      desktopReplicaCodecs
    );
    const relay = await startLocalReplicaRelay({ database: join(directory, "relay.db") }),
      provider = new LoopbackReplicaProvider(relay.url, relay.token),
      files = new ReplicaResourceFiles(store, join(directory, "desktop-files"), provider),
      native = nativeFiles(nativeDir, join(directory, "native.log"));
    const originals: { file: string; hash: string }[] = [],
      records: {
        reference: string;
        manifest: ChunkManifest;
        hash: string;
        size: number;
        direction: string;
      }[] = [];
    let rollbacks = 0,
      reopens = 0,
      delays = 0,
      corrupt = 0,
      duplicates = 0;
    try {
      const resourceRoot = process.env.TAU_REPLICA_RESOURCE_SOURCE;
      if (!resourceRoot) throw new Error("real resource source required");
      const realFiles = readdirSync(resourceRoot, { recursive: true })
        .filter((name): name is string => typeof name === "string")
        .map(name => join(resourceRoot, name))
        .filter(
          file => /\.(png|jpg|jpeg|webp|pdf|mp3|mp4|m4a)$/i.test(file) && statSync(file).isFile()
        )
        .sort((a, b) => statSync(b).size - statSync(a).size)
        .slice(0, 8);
      if (realFiles.length !== 8) throw new Error("eight real managed resources required");
      const inputs: string[] = [];
      for (const [index, file] of realFiles.entries()) {
        const bytes = readFileSync(file);
        originals.push({ file, hash: hash(bytes) });
        const target = join(nativeDir, "resources", `real-${index}.bin`);
        copyFileSync(file, target);
        inputs.push(target);
      }
      const common = Buffer.alloc(CHUNK_BYTES, 37);
      for (let index = 0; index < 16; index++) {
        const path = join(nativeDir, "resources", `generated-${index}.bin`);
        writeFileSync(path, Buffer.concat([common, Buffer.alloc(513 + index, index)]));
        inputs.push(path);
      }
      for (const [index, input] of inputs.entries()) {
        const bytesHash = hash(readFileSync(input));
        let reference: string, manifest: ChunkManifest;
        if (index % 2 === 0) {
          if (index % 6 === 0) {
            await native.request({ action: "fail" });
            await expect(native.request({ action: "import", reference: input })).rejects.toThrow(
              "native resource receipt fault"
            );
            await native.request({ action: "resume" });
            rollbacks++;
          }
          const result = await native.request<{ reference: string; manifest: ChunkManifest }>({
            action: "import",
            reference: input,
          });
          reference = result.reference;
          manifest = result.manifest;
          readResourceManifest(manifest, bytes => hash(bytes));
          store.write(conn =>
            conn
              .prepare("INSERT OR IGNORE INTO resource_blobs VALUES(?,?)")
              .run(manifest.rootHash, canonicalJson(manifest))
          );
          for (const [part, chunk] of manifest.chunks.entries()) {
            const bytes = await native.request<string>({ action: "read", reference, index: part });
            await provider.putImmutable(
              `${libraryObjectRoot("library", "epoch")}resources/chunks/${chunk.sha256}.bin`,
              Buffer.from(bytes, "base64")
            );
          }
          expect(await files.transfer(reference)).toBe(true);
        } else {
          reference = await files.importFile(input);
          manifest = JSON.parse(
            String(
              desktopDb
                .prepare("SELECT manifest FROM resource_blobs WHERE id=?")
                .pluck()
                .get(reference.slice(13))
            )
          );
          db.prepare("INSERT OR IGNORE INTO resource_blobs VALUES(?,?)").run(
            manifest.rootHash,
            canonicalJson(manifest)
          );
          await files.transfer(reference);
          const late = manifest.chunks.length - 1;
          for (const [part, chunk] of manifest.chunks.entries()) {
            const name = `${libraryObjectRoot("library", "epoch")}resources/chunks/${chunk.sha256}.bin`,
              bytes = await provider.get(name);
            if (!bytes) throw new Error("HTTP part missing");
            if (part === late && index % 4 === 1) {
              expect(await native.request({ action: "resolve", reference })).toBeNull();
              delays++;
              continue;
            }
            if (part === late && index % 4 === 3) {
              await expect(
                native.request({
                  action: "install",
                  reference,
                  index: part,
                  bytes: Buffer.from([0, 1, 2]).toString("base64"),
                })
              ).rejects.toThrow("校验失败");
              corrupt++;
            }
            await native.request({
              action: "install",
              reference,
              index: part,
              bytes: Buffer.from(bytes).toString("base64"),
            });
          }
          if (index % 4 === 1) {
            await native.request({ action: "reopen" });
            reopens++;
            const chunk = manifest.chunks[late];
            if (!chunk) throw new Error("late part missing");
            const bytes = await provider.get(
              `${libraryObjectRoot("library", "epoch")}resources/chunks/${chunk.sha256}.bin`
            );
            if (!bytes) throw new Error("late HTTP part missing");
            await native.request({
              action: "install",
              reference,
              index: late,
              bytes: Buffer.from(bytes).toString("base64"),
            });
          }
        }
        const nativePath = await native.request<string>({ action: "resolve", reference }),
          desktopPath = await files.resolve(reference);
        if (!nativePath || !desktopPath) throw new Error("resource not ready");
        expect(hash(readFileSync(nativePath))).toBe(bytesHash);
        expect(hash(readFileSync(desktopPath))).toBe(bytesHash);
        const again = await native.request<{ reference: string }>({
          action: "import",
          reference: input,
        });
        expect(again.reference).toBe(reference);
        duplicates++;
        records.push({
          reference,
          manifest,
          hash: bytesHash,
          size: manifest.size,
          direction: index % 2 === 0 ? "mobile-to-desktop" : "desktop-to-mobile",
        });
      }
      if (process.env.TAU_STORAGE_ATTACHMENTS === "1") {
        // 40 版数据导出共享历史区段。每版新增一整块，网络只拉一次相同内容。
        const fileHash = async (path: string) => {
          const sha = createHash("sha256");
          for await (const bytes of createReadStream(path)) sha.update(bytes);
          return sha.digest("hex");
        };
        const count = (256 * 1024 * 1024) / CHUNK_BYTES;
        const downloaded = new Set<string>();
        const input = join(directory, "export.csv");
        const chunk = Buffer.alloc(CHUNK_BYTES);
        for (let row = 0; row < chunk.length / 64; row++) {
          const line =
            String(row).padStart(10, "0") +
            ",reading-list," +
            String(row % 1000).padStart(4, "0") +
            ",reviewed," +
            String(row * 13).padStart(12, "0");
          chunk.write(line.padEnd(63, " ") + "\n", row * 64);
        }
        for (let index = 0; index < 40; index++) {
          const space = statfsSync(directory);
          if (space.bavail * space.bsize < 12 * 1024 ** 3)
            throw new Error("insufficient isolated benchmark space");
          writeFileSync(input, "");
          for (let part = 0; part < count; part++) {
            const segment = part === count - 1 ? count + index : part;
            for (let at = 0; at < chunk.length; at += 64)
              chunk.write(String(segment).padStart(4, "0"), at);
            appendFileSync(input, chunk);
          }
          const expected = await fileHash(input);
          const reference = await files.importFile(input);
          const manifest = JSON.parse(
            String(
              desktopDb
                .prepare("SELECT manifest FROM resource_blobs WHERE id=?")
                .pluck()
                .get(reference.slice(13))
            )
          ) as ChunkManifest;
          expect(manifest.size).toBe(256 * 1024 * 1024);
          db.prepare("INSERT INTO resource_blobs VALUES(?,?)").run(
            manifest.rootHash,
            canonicalJson(manifest)
          );
          await files.transfer(reference);
          for (const [part, descriptor] of manifest.chunks.entries()) {
            if (downloaded.has(descriptor.sha256)) continue;
            const bytes = await provider.get(
              libraryObjectRoot("library", "epoch") +
                "resources/chunks/" +
                descriptor.sha256 +
                ".bin"
            );
            if (!bytes) throw new Error("missing attachment chunk");
            await native.request({
              action: "install",
              reference,
              index: part,
              bytes: Buffer.from(bytes).toString("base64"),
            });
            downloaded.add(descriptor.sha256);
          }
          const ready = await native.request<string>({ action: "resolve", reference });
          if (!ready) throw new Error("attachment not assembled");
          expect(await fileHash(ready)).toBe(expected);
          appendFileSync(
            join(directory, "attachments.jsonl"),
            JSON.stringify({
              index,
              bytes: manifest.size,
              sha256: expected,
              chunksDownloaded: downloaded.size,
            }) + "\n"
          );
          records.push({
            reference,
            manifest,
            hash: expected,
            size: manifest.size,
            direction: "desktop-to-mobile",
          });
        }
        unlinkSync(input);
      }
      for (const original of originals)
        expect(hash(readFileSync(original.file))).toBe(original.hash);
      expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
      expect(db.pragma("foreign_key_check")).toEqual([]);
      expect(db.prepare("SELECT id,manifest FROM resource_blobs ORDER BY id").all()).toEqual(
        desktopDb.prepare("SELECT id,manifest FROM resource_blobs ORDER BY id").all()
      );
      const report = {
        directory,
        records,
        originals,
        files: records.length,
        logicalBytes: records.reduce((n, r) => n + r.size, 0),
        rollbacks,
        reopens,
        delays,
        corrupt,
        duplicates,
        realHttp: true,
        realNativePorts: true,
        sourceUnchanged: true,
        nativeGenericCapturePending: true,
        automaticMobileTransportPending: true,
        fullObjectiveComplete: false,
      };
      writeFileSync(join(directory, "summary.json"), JSON.stringify(report, null, 2));
      writeFileSync(
        resolve("../../output/replica-business/mobile-resource-files-latest.json"),
        JSON.stringify(report, null, 2)
      );
    } finally {
      await native.close();
      store.close();
      db.close();
      await relay.close();
    }
  },
  process.env.TAU_STORAGE_ATTACHMENTS === "1" ? 7200000 : 300000
);

it.runIf(process.env.TAU_MOBILE_RESOURCE_CACHE === "1")(
  "移动正式资源编排经真实Rust端口回收冷副本、保护在用原件并按需取回相同原字节",
  async () => {
    const { MobileReplicaResources } =
      await import("../../../../mobile/src/services/replica-resources");
    const directory = resolve("../../output/replica-business/mobile-resource-cache", randomUUID());
    mkdirSync(join(directory, "resources"), { recursive: true });
    const db = new Database(join(directory, "main.db"));
    db.exec(schema);
    db.exec(
      "INSERT INTO library_identity VALUES(1,'library','base',NULL,1);INSERT INTO schema_meta VALUES('local_generation','generation',1)"
    );
    const native = nativeFiles(directory, join(directory, "native.log"));
    let store: ReplicaStore | undefined;
    try {
      const originals = [Buffer.from([0, 255, 128, 2]), Buffer.from([1, 0, 254, 3, 4])],
        references: string[] = [];
      for (const [index, bytes] of originals.entries()) {
        const path = join(directory, "resources", `original-${index}.bin`);
        writeFileSync(path, bytes);
        const saved = await native.request<{ reference: string }>({
          action: "import",
          reference: path,
        });
        references.push(saved.reference);
      }
      const catalog = readReplicationCatalog(db),
        audit = auditMainReplicationCatalog(catalog);
      store = await ReplicaStore.open(
        new ReplicaDriver({}, db),
        { source: "library", epoch: "epoch", actor: "mobile" },
        Object.fromEntries(
          catalog.map(table => [
            table.name,
            table.name === "resource_blobs" ? audit.policies[table.name] : { scope: "local" },
          ])
        ),
        undefined,
        undefined,
        desktopReplicaCodecs
      );
      let stopAfterTransfer = false,
        now = 0;
      const objects = new Map<string, Uint8Array>();
      const provider = {
        async get(name: string) {
          if (stopAfterTransfer && name.includes("/resources/chunks/")) {
            now += 60000;
            stopAfterTransfer = false;
          }
          return objects.get(name)?.slice();
        },
        async putImmutable(name: string, bytes: Uint8Array) {
          objects.set(name, bytes.slice());
        },
        async list(prefix: string) {
          return { names: [...objects.keys()].filter(name => name.startsWith(prefix)) };
        },
      };
      const mobile = new MobileReplicaResources(
        {
          database: "library",
          configuration: {
            sourceId: "library",
            epoch: "epoch",
            actor: "mobile",
            generation: "generation",
            profileHash: store.profile.hash,
            tables: ["resource_blobs", "resource_local_files"],
          },
        },
        { rows: async sql => db.prepare(sql).all() as Record<string, unknown>[] },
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
        0
      );
      const hot = references[0],
        cold = references[1];
      if (!hot || !cold) throw new Error("缺少实际原生资源");
      const hotPath = await mobile.resolve(hot);
      if (!hotPath) throw new Error("在用文件未就绪");
      const input = await native.request<{ path: string; chunk: string }>({
        action: "readSyncInput",
        reference: hot,
        index: 0,
        background: true,
      });
      expect(input.path).toBe(hotPath);
      expect(Buffer.from(input.chunk, "base64")).toEqual(originals[0]);
      await expect(
        native.request({ action: "readSyncInput", reference: hot, index: 1, background: true })
      ).rejects.toThrow("RESOURCE_INVALID");
      const originalFacts = db.prepare("SELECT * FROM resource_blobs ORDER BY id").all();
      const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
      stopAfterTransfer = true;
      let limited;
      try {
        limited = await mobile.sync();
      } finally {
        clock.mockRestore();
      }
      expect(limited).toMatchObject({ examined: 1, pending: 1, failed: [] });
      expect(await mobile.sync()).toMatchObject({ pending: 0, failed: [] });
      expect(readFileSync(hotPath)).toEqual(originals[0]);
      expect(
        await native.request({ action: "resolve", reference: cold, background: true })
      ).toBeNull();
      expect(await mobile.sync()).toMatchObject({ pending: 0, failed: [] });
      expect(
        await native.request({ action: "resolve", reference: cold, background: true })
      ).toBeNull();
      const remote = new Map([...objects].map(([name, bytes]) => [name, hash(bytes)]));
      const coldPath = await mobile.resolve(cold);
      if (!coldPath) throw new Error("冷副本按需取回失败");
      expect(readFileSync(coldPath)).toEqual(originals[1]);
      expect(new Map([...objects].map(([name, bytes]) => [name, hash(bytes)]))).toEqual(remote);
      expect(db.prepare("SELECT * FROM resource_blobs ORDER BY id").all()).toEqual(originalFacts);
      expect(db.prepare("SELECT count(*) AS total FROM replica_events").get()).toEqual({
        total: 0n,
      });
      expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
      expect(db.pragma("foreign_key_check")).toEqual([]);
      writeFileSync(
        join(directory, "expected.json"),
        JSON.stringify(
          {
            references,
            originals: originals.map(bytes => hash(bytes)),
            remote: Object.fromEntries(remote),
            passed: true,
          },
          null,
          2
        )
      );
      console.info(`[stage5-mobile-cache] ${directory}`);
    } finally {
      await native.close();
      if (store) store.close();
      else db.close();
    }
  },
  120000
);

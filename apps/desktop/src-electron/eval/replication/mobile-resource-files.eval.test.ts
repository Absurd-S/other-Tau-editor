// @vitest-environment node
import { expect, it, vi } from "vitest";
vi.mock("electron");
vi.mock("../../main/modules/video-note-index-queue");
import Database from "better-sqlite3";
import { createHash, randomUUID } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  copyFileSync,
  readdirSync,
  statSync,
} from "node:fs";
import { join, resolve } from "node:path";
import schema from "@tau/db-schema/schema/main.sql?raw";
import { canonicalJson, readResourceManifest, type TablePolicy } from "@tau/db-schema/replication";
import { CHUNK_BYTES, type ChunkManifest } from "@tau/db-schema/sync-protocol";
import { auditMainReplicationCatalog } from "@tau/db-schema/main-replication";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { ReplicaStore } from "@tau/database-replication/store";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { desktopReplicaCodecs } from "../../main/modules/database-replication/codecs";
import { ReplicaResourceFiles } from "../../main/modules/database-replication/resource-files";
import {
  startLocalReplicaRelay,
  LoopbackReplicaProvider,
} from "../../main/modules/database-replication/local-relay";
import { libraryObjectRoot } from "@tau/database-replication/transport";
import { nativeResourcePort } from "./native-resource-port";
const hash = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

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
      native = nativeResourcePort(nativeDir, join(directory, "native.log"));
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
  300000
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
    const native = nativeResourcePort(directory, join(directory, "native.log"));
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
      const objects = new Map<string, Uint8Array>();
      const provider = {
        async get(name: string) {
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
      const originalFacts = db.prepare("SELECT * FROM resource_blobs ORDER BY id").all();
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

// @vitest-environment node
import { expect, it, vi } from "vitest";
vi.mock("electron");
vi.mock("../../main/modules/video-note-index-queue");
import Database from "better-sqlite3";
import { createHash, randomUUID } from "node:crypto";
import {
  constants,
  copyFileSync,
  createReadStream,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import SCHEMA_REVISION from "@tau/db-schema/schema/main-version.json";
import { decodeReplicaPeerRecord } from "@tau/db-schema/replication";
import { auditMainReplicationCatalog } from "@tau/db-schema/main-replication";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import {
  mainReplicaProtocolOptions,
  mainReplicaStoreOptions,
} from "@tau/database-replication/main/storage";
import {
  describeMainReplicaSchemaHistory,
  recoverMainReplicaProfilePath,
  type ProfileAnchor,
} from "@tau/database-replication/main/profile-material";
import type { CapturedSourceConfiguration } from "@tau/database-replication/captured-source";
import { ReplicaStore } from "@tau/database-replication/store";
import {
  AutomaticReplicaSync,
  bytesHash,
  libraryObjectRoot,
  type ReplicaDataScope,
} from "@tau/database-replication/transport";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { desktopReplicaCodecs } from "../../main/modules/database-replication/codecs";
import { contentReplicaProjection } from "../../main/modules/database-replication/content-projection";
import { ReplicaResourceFiles } from "../../main/modules/database-replication/resource-files";
import { ensureMainSchema } from "../../main/modules/main-schema";
import {
  LoopbackReplicaProvider,
  startLocalReplicaRelay,
} from "../../main/modules/database-replication/local-relay";

const owned = (file: string) => {
  const path = resolve(file),
    within = relative(resolve("../../output/replica-business"), path);
  if (isAbsolute(within) || within.startsWith(".."))
    throw new Error("isolated acceptance material required");
  return path;
};
async function hash(file: string) {
  const value = createHash("sha256");
  for await (const bytes of createReadStream(file)) value.update(bytes);
  return value.digest("hex");
}
async function backup(source: string, target: string) {
  const db = new Database(owned(source), { readonly: true, fileMustExist: true });
  try {
    const cookie = Number(db.pragma("schema_version", { simple: true }));
    await db.backup(target);
    const copy = new Database(target);
    try {
      copy.unsafeMode(true);
      copy.pragma(`schema_version=${cookie}`);
    } finally {
      copy.close();
    }
  } finally {
    db.close();
  }
}

it.runIf(!!process.env.TAU_PHYSICAL_FULL_PEER)(
  "真机全库与离线新增冷重开完成后，桌面从提供方一致性副本接纳真实手机输入，原资料和事件不重发",
  async () => {
    const input = owned(process.env.TAU_PHYSICAL_FULL_PEER ?? "");
    const fixture = JSON.parse(readFileSync(join(input, "fixture.json"), "utf8")) as {
      id: string;
      source: string;
      sourceSha256: string;
      fullReceiverVerified: boolean;
    };
    const sequence = JSON.parse(readFileSync(join(input, "device-sequence.json"), "utf8")) as {
      stage: string;
      coldPuts: number;
      postInputColdPuts: number;
      unchangedOriginalObjectPuts: number;
      finalSnapshot: string;
      finalSql: { database: string; actualInputPreserved: boolean };
    };
    expect(sequence.stage).toBe("awaiting-independent-phone-and-peer-audit");
    expect([
      sequence.coldPuts,
      sequence.postInputColdPuts,
      sequence.unchangedOriginalObjectPuts,
    ]).toEqual([0, 0, 0]);
    expect(sequence.finalSql.actualInputPreserved).toBe(true);
    expect(fixture.fullReceiverVerified).toBe(true);
    const source = owned(fixture.source),
      phone = owned(sequence.finalSql.database),
      pristinePhone = owned(
        join(sequence.finalSnapshot, relative(join(sequence.finalSnapshot, "audit"), phone))
      );
    const sourceHash = await hash(source),
      phoneHash = await hash(phone),
      pristinePhoneHash = await hash(pristinePhone),
      providerInputHash = await hash(join(input, "objects.db"));
    expect(sourceHash).toBe(fixture.sourceSha256);
    const directory = resolve("../../output/replica-business/phone-capacity-peer", randomUUID());
    mkdirSync(directory, { recursive: true });
    mkdirSync(join(directory, "receiver"));
    const file = join(directory, "receiver", "peer.db"),
      mappedPhone = join(directory, "phone-mapped.db");
    await backup(source, file);
    await backup(phone, mappedPhone);
    await backup(join(input, "objects.db"), join(directory, "relay.db"));
    const copy = new Database(file),
      phoneCopy = new Database(mappedPhone);
    const phoneActor = phoneCopy.prepare("SELECT actor_id FROM replica_state").pluck().get();
    try {
      ensureMainSchema(copy);
      const files = join(directory, "original-resources");
      mkdirSync(files);
      for (const row of copy
        .prepare("SELECT blob_id,file_path FROM resource_local_files")
        .all() as { blob_id: string; file_path: string }[]) {
        const original = owned(row.file_path),
          target = join(files, row.blob_id);
        copyFileSync(original, target, constants.COPYFILE_FICLONE);
        expect(await hash(target)).toBe(await hash(original));
        copy
          .prepare("UPDATE resource_local_files SET file_path=? WHERE blob_id=?")
          .run(target, row.blob_id);
      }
      for (const row of phoneCopy
        .prepare("SELECT blob_id,file_path FROM resource_local_files")
        .all() as { blob_id: string; file_path: string }[]) {
        const offset = row.file_path.indexOf("/Library/");
        if (offset < 0) throw new Error("phone resource is outside the preserved Library snapshot");
        const target = owned(join(sequence.finalSnapshot, row.file_path.slice(offset + 1)));
        phoneCopy
          .prepare("UPDATE resource_local_files SET file_path=? WHERE blob_id=?")
          .run(target, row.blob_id);
      }
    } finally {
      copy.close();
      phoneCopy.close();
    }
    const relay = await startLocalReplicaRelay({ database: join(directory, "relay.db") });
    let store: ReplicaStore | undefined, sync: AutomaticReplicaSync | undefined;
    try {
      const metadata = new Database(file, { readonly: true, fileMustExist: true });
      let configuration: CapturedSourceConfiguration, anchor: ProfileAnchor, policies;
      try {
        configuration = JSON.parse(
          metadata
            .prepare("SELECT configuration FROM replica_capture_state")
            .pluck()
            .get() as string
        );
        expect(configuration.actor).not.toBe(phoneActor);
        const path = JSON.parse(
          metadata
            .prepare("SELECT value FROM schema_meta WHERE key='replica:profile-path'")
            .pluck()
            .get() as string
        ) as { steps: ReplicaDataScope[] };
        const origin = path.steps[0];
        if (!origin) throw new Error("original profile origin missing");
        anchor = {
          ...configuration,
          profileHash: origin.profile,
          schemaRevision: origin.schemaRevision,
          dataScope: origin,
        };
        const audit = auditMainReplicationCatalog(readReplicationCatalog(metadata));
        expect(audit.issues).toEqual([]);
        policies = audit.policies;
      } finally {
        metadata.close();
      }
      const open = () =>
        ReplicaStore.open(
          new ReplicaDriver({}, file),
          {
            source: configuration.sourceId,
            epoch: configuration.epoch,
            actor: configuration.actor,
          },
          policies,
          undefined,
          undefined,
          desktopReplicaCodecs,
          {
            ...mainReplicaStoreOptions(policies, { content: contentReplicaProjection }),
            initialization: "resume",
            resolvePreviousProfiles: async (db, profile) =>
              (await recoverMainReplicaProfilePath(db, anchor, profile, SCHEMA_REVISION))
                .previousProfiles,
            schemaHistory: async (db, profile) =>
              (await describeMainReplicaSchemaHistory(db, anchor, profile, SCHEMA_REVISION))?.bytes,
          }
        );
      const puts: string[] = [],
        uploaded = new Map<string, Uint8Array>();
      const originalProvider = new Database(join(input, "objects.db"), { readonly: true });
      const originalNames = new Set(
        originalProvider.prepare("SELECT name FROM objects").pluck().all() as string[]
      );
      originalProvider.close();
      expect(originalNames.size).toBeGreaterThan(0);
      class ObservedProvider extends LoopbackReplicaProvider {
        override async putImmutable(name: string, bytes: Uint8Array) {
          // v2首次接管允许发布本设备水位，既有对象仍禁止重传。
          expect(originalNames.has(name)).toBe(false);
          const record = decodeReplicaPeerRecord(bytes);
          expect(record.kind).toBe("watermark");
          expect(record.source).toBe(configuration.sourceId);
          expect(record.epoch).toBe(configuration.epoch);
          expect(record.actor).toBe(configuration.actor);
          expect(record.issuer).toBe(configuration.actor);
          expect(name).toBe(
            `${libraryObjectRoot(record.source, record.epoch)}peers/${bytesHash(Buffer.from(record.actor))}/${bytesHash(bytes)}.json`
          );
          puts.push(name);
          uploaded.set(name, Uint8Array.from(bytes));
          await super.putImmutable(name, bytes);
        }
      }
      const provider = new ObservedProvider(relay.url, relay.token);
      const start = async () => {
        const current = (store = await open());
        const resources = new ReplicaResourceFiles(
          current,
          join(directory, "peer-files"),
          provider
        );
        sync = new AutomaticReplicaSync(
          current,
          provider,
          SCHEMA_REVISION,
          600000,
          check => resources.sync(check),
          anchor.dataScope
        );
        await sync.start();
        await sync.flush();
        return current;
      };
      const current = await start();
      const marker = `容量验收新增正文 ${fixture.id}`;
      expect(
        Number(
          current.driver.db
            .prepare(
              "SELECT count(*) FROM cards k JOIN contents c ON c.id=k.content_id WHERE instr(c.content,?)>0"
            )
            .pluck()
            .get(marker)
        )
      ).toBe(1);
      expect(new Set(puts).size).toBe(puts.length);
      const receivePeerPuts = [...puts];
      for (const bytes of uploaded.values()) {
        const row = current.driver.db
          .prepare("SELECT payload,status,published FROM replica_peer_records WHERE digest=?")
          .get(bytesHash(bytes)) as { payload: Buffer; status: string; published: bigint };
        expect(row.payload).toEqual(Buffer.from(bytes));
        expect(row.status).toBe("known");
        expect(row.published).toBe(1n);
      }
      await sync?.stop();
      store?.close();
      store = undefined;
      puts.length = 0;
      const reopened = await start();
      expect(puts).toEqual([]);
      expect(reopened.driver.db.pragma("integrity_check", { simple: true })).toBe("ok");
      expect(reopened.driver.db.pragma("foreign_key_check")).toEqual([]);
      await sync?.stop();
      const target = join(directory, "receiver", "final-peer.db");
      await reopened.driver.db.backup(target);
      expect(await hash(source)).toBe(sourceHash);
      expect(await hash(phone)).toBe(phoneHash);
      expect(await hash(pristinePhone)).toBe(pristinePhoneHash);
      expect(await hash(join(input, "objects.db"))).toBe(providerInputHash);
      const report = {
        passed: true,
        directory,
        phoneSnapshot: sequence.finalSnapshot,
        phone,
        mappedPhone,
        source: mappedPhone,
        target,
        capacityRoot: input,
        originalSource: source,
        originalSourceSha256: sourceHash,
        sourceSha256: await hash(mappedPhone),
        sourceHash,
        phoneHash,
        pristinePhone,
        pristinePhoneHash,
        sourceAndPristinePhoneUnchanged: true,
        actualPhoneInput: marker,
        receiveDataPuts: 0,
        receivePeerPuts,
        coldPuts: 0,
        providerInputHash,
        schemaRevision: SCHEMA_REVISION,
        protocolEpoch: mainReplicaProtocolOptions().protocolEpoch,
        livePhoneProviderWritten: false,
        providerConsistentCopy: true,
        physicalPhoneSnapshot: true,
        independentAuditPending: true,
        fullObjectiveComplete: false,
      };
      writeFileSync(join(directory, "summary.json"), JSON.stringify(report, null, 2));
      writeFileSync(
        resolve("../../output/replica-business/phone-capacity-peer-latest.json"),
        JSON.stringify(report, null, 2)
      );
    } finally {
      await sync?.stop();
      store?.close();
      await relay.close();
    }
  },
  1800000
);

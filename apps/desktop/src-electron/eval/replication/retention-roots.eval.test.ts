import { standardReplicaCodecs } from "@tau/collaboration/replication";
import { readReplicaRetentionRoots } from "@tau/database-replication/retention-roots";
import { ReplicaStore } from "@tau/database-replication/store";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { canonicalJson, type RowReference, type TablePolicy } from "@tau/db-schema/replication";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";

const target = "kept_objects";
const ref = (id: string): RowReference => ({
  table: target,
  birth: "keyed",
  key: canonicalJson([["id", { kind: "values", values: [{ kind: "text", value: id }] }]]),
});
async function fixture(platform: "node" | "wasm") {
  const runtime = platform === "wasm" ? await WasmReplicaRuntime.create() : undefined;
  const driver = runtime ? runtime.open() : new ReplicaDriver();
  driver.db.exec(`CREATE TABLE kept_objects(id TEXT PRIMARY KEY NOT NULL,data BLOB);
    CREATE TABLE current_owners(id INTEGER PRIMARY KEY AUTOINCREMENT,object_id TEXT REFERENCES kept_objects(id));
    CREATE TABLE retained_snapshots(id TEXT PRIMARY KEY NOT NULL,object_id TEXT REFERENCES kept_objects(id),retired INTEGER);
    CREATE TABLE nested_owners(id INTEGER PRIMARY KEY AUTOINCREMENT,payload TEXT);
    CREATE TABLE poly_owners(id INTEGER PRIMARY KEY AUTOINCREMENT,payload TEXT);
    CREATE TABLE private_pins(id INTEGER PRIMARY KEY,object_id TEXT);
    CREATE TABLE old_packets(id TEXT PRIMARY KEY NOT NULL,source TEXT,component TEXT,reason TEXT,origin TEXT,bytes INTEGER,parts INTEGER);
    CREATE TABLE old_packet_parts(owner TEXT,part INTEGER,data BLOB,PRIMARY KEY(owner,part));
    INSERT INTO kept_objects VALUES('live',x'00FF80'),('history',x'01'),('nested',x'02'),('poly',x'06'),('private',x'03'),('deleted',x'04'),('unheld',x'05');
    INSERT INTO current_owners VALUES(1,'live'),(2,'deleted');
    INSERT INTO retained_snapshots VALUES('retained-original','history',1);
    INSERT INTO nested_owners VALUES(1,'{"refs":["nested"]}');INSERT INTO poly_owners VALUES(1,'{"kind":"retained","link":"poly"}');INSERT INTO private_pins VALUES(1,'private')`);
  const policies: Record<string, TablePolicy> = {
    kept_objects: { identity: "natural" },
    current_owners: {},
    retained_snapshots: { identity: "natural" },
    nested_owners: {
      codecs: { payload: "json-object@1" },
      jsonReferences: { payload: [{ path: ["refs", "*"], targetTable: target }] },
    },
    poly_owners: {
      codecs: { payload: "json-object@1" },
      jsonReferences: {
        payload: [
          {
            path: ["link"],
            discriminator: "kind",
            targetTable: "current_owners",
            variants: { retained: target, current: "current_owners" },
            required: false,
          },
        ],
      },
    },
    private_pins: { scope: "local" },
    old_packets: {
      scope: "local",
      chunkedBlob: {
        partsTable: "old_packet_parts",
        owner: "owner",
        index: "part",
        data: "data",
        hash: "id",
        byteLength: "bytes",
        partCount: "parts",
        chunkBytes: 16384,
        format: {
          type: "sqlite-row@1",
          source: "source",
          component: "component",
          reason: "reason",
          table: "origin",
        },
      },
    },
    old_packet_parts: { scope: "local" },
  };
  const local = {
    read: () => ({
      complete: true,
      roots: (
        driver.db
          .prepare("SELECT object_id FROM private_pins ORDER BY id")
          .pluck()
          .all() as string[]
      ).map(ref),
    }),
  };
  const store = await ReplicaStore.open(
    driver,
    { source: "root-contract", epoch: "epoch", actor: platform },
    policies,
    undefined,
    undefined,
    standardReplicaCodecs,
    { protocolEpoch: 1, compatibleReadEpochs: [], localRoots: local }
  );
  store.write(db => db.exec("DELETE FROM current_owners WHERE id=2"));
  return {
    store,
    driver,
    policies,
    read: () => store.retentionRoots(target),
    local,
  };
}

for (const platform of ["node", "wasm"] as const) {
  it(`${platform}声明的当前引用、嵌套引用、保留历史原件与本机持有合并为完整只读根，删除拥有者不再持有`, async () => {
    const f = await fixture(platform);
    try {
      const before = f.driver.db.serialize();
      const result = f.read();
      expect(result.complete).toBe(true);
      expect(result.blockers).toEqual([]);
      expect(result.roots).toEqual(["history", "live", "nested", "poly", "private"].map(ref));
      expect(f.read()).toEqual(result);
      expect(f.driver.db.serialize()).toEqual(before);
      f.driver.db.prepare("INSERT INTO private_pins VALUES(2,'unheld')").run();
      expect(f.read().roots).toEqual(
        ["history", "live", "nested", "poly", "private", "unheld"].map(ref)
      );
      const directory = resolve("../../output/replica-business/retention-roots", randomUUID());
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, `${platform}.sqlite`), f.driver.db.serialize());
      writeFileSync(join(directory, "roots.json"), canonicalJson(f.read()));
      console.info("[retention-roots]", directory);
    } finally {
      f.store.close();
    }
  });
  it(`${platform}未封口输入、不透明旧材料及未确认的本机根均不授予回收资格且原材料保留`, async () => {
    const f = await fixture(platform);
    try {
      expect(
        readReplicaRetentionRoots({ store: f.store, target, policies: f.policies }).blockers
      ).toContain("local-roots-unconfirmed");
      const event = f.driver.db.prepare("SELECT id FROM replica_events LIMIT 1").pluck().get();
      f.driver.db.prepare("INSERT INTO replica_publication_pending(event_id)VALUES(?)").run(event);
      f.driver.db.exec(
        "INSERT INTO old_packets VALUES('opaque','source','component','retained','unknown',1,1);INSERT INTO old_packet_parts VALUES('opaque',0,x'FF')"
      );
      const before = f.driver.db.serialize();
      const result = f.read();
      expect(result.complete).toBe(false);
      expect(result.blockers).toEqual(["opaque-material", "pending-input"]);
      expect(f.driver.db.serialize()).toEqual(before);
      expect(
        readReplicaRetentionRoots({
          store: f.store,
          target,
          policies: f.policies,
          local: {
            read(db) {
              db.exec("DELETE FROM private_pins");
              return { complete: true, roots: [] };
            },
          },
        })
      ).toMatchObject({ complete: false, blockers: expect.arrayContaining(["inspection-failed"]) });
      expect(f.driver.db.serialize()).toEqual(before);
      expect(f.driver.db.prepare("SELECT event_id FROM replica_outbox").pluck().all()).toEqual([
        event,
      ]);
      f.store.acceptSchema({
        protocolEpoch: 1,
        schemaRevision: 1,
        profileHash: f.store.profile.hash,
        material: await f.store.schemaMaterial(),
      });
      f.driver.db
        .prepare(
          "INSERT INTO replica_unknown_state VALUES('future','key','birth','field',?,?,x'0080FF')"
        )
        .run(event, f.store.profile.hash);
      const unknown = f.driver.db.serialize();
      expect(f.read()).toMatchObject({
        complete: false,
        blockers: expect.arrayContaining(["unknown-state"]),
      });
      expect(f.driver.db.serialize()).toEqual(unknown);
    } finally {
      f.store.close();
    }
  });
  it(`${platform}损坏逻辑材料或不存在的本机持有目标只能阻止核验，不能清理或修复原值`, async () => {
    const f = await fixture(platform);
    try {
      f.driver.db.prepare("INSERT INTO private_pins VALUES(2,'missing')").run();
      expect(f.read().blockers).toContain("missing-target");
      f.driver.db
        .prepare(
          "UPDATE replica_rows SET materialized=x'FF' WHERE id=(SELECT id FROM replica_identity WHERE row_key=?)"
        )
        .run(
          new (await import("@tau/database-replication/reference-storage")).ReplicaIdentities(
            f.driver.db
          ).key(ref("live"))
        );
      const before = f.driver.db.serialize();
      expect(f.read()).toMatchObject({
        complete: false,
        blockers: expect.arrayContaining(["inspection-failed"]),
      });
      expect(f.driver.db.serialize()).toEqual(before);
    } finally {
      f.store.close();
    }
  });
}

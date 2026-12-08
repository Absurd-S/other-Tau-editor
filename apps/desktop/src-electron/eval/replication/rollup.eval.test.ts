import { expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { ReplicaStore } from "@tau/database-replication/store";
import { AutomaticReplicaSync, bytesHash } from "@tau/database-replication/transport";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { standaloneImage } from "@tau/database-replication/physical";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";

const sql =
  "CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT);CREATE TABLE fail_parent(id INTEGER PRIMARY KEY);CREATE TABLE fail_child(id INTEGER REFERENCES fail_parent(id) DEFERRABLE INITIALLY DEFERRED)";
const policies = {
  entries: {},
  fail_parent: { scope: "local" as const },
  fail_child: { scope: "local" as const },
};
const epoch1 = { protocolEpoch: 1 },
  epoch2 = { protocolEpoch: 2, compatibleReadEpochs: [1] };

for (const platform of ["node", "wasm"] as const)
  it(`${platform}显式兼容旧轨道及旧未知材料，升级不重传旧包；旧端遇新代次停推并完整保全离线队列`, async () => {
    const runtime = platform === "wasm" ? await WasmReplicaRuntime.create() : undefined;
    const left = runtime ? runtime.open() : new ReplicaDriver(),
      right = runtime ? runtime.open() : new ReplicaDriver();
    left.db.exec(sql);
    right.db.exec(sql);
    const configuration = {
      source: `epoch-upgrade-${platform}`,
      epoch: "library-epoch",
      actor: "left",
    };
    let a = await ReplicaStore.open(
      left,
      configuration,
      policies,
      undefined,
      undefined,
      {},
      epoch1
    );
    const previous = a.profile,
      checkpoint = a.checkpoint();
    let b = await ReplicaStore.open(
      right,
      { ...configuration, actor: "right" },
      policies,
      checkpoint,
      undefined,
      {},
      epoch1
    );
    b.close({ keepDatabase: true });
    right.db.exec("ALTER TABLE entries ADD COLUMN extra BLOB");
    b = await ReplicaStore.open(
      right,
      { ...configuration, actor: "right" },
      policies,
      undefined,
      undefined,
      {},
      { ...epoch1, previousProfiles: [previous], initialization: "resume" }
    );
    const origin = { schemaRevision: 1, profile: previous.hash };
    const objects = new Map<string, Uint8Array>(),
      puts: string[] = [];
    const provider = {
      async get(name: string) {
        return objects.get(name)?.slice();
      },
      async putImmutable(name: string, bytes: Uint8Array) {
        const saved = objects.get(name);
        if (saved && bytesHash(saved) !== bytesHash(bytes)) throw new Error("immutable conflict");
        objects.set(name, bytes.slice());
        puts.push(name);
      },
      async list(prefix: string) {
        return { names: [...objects.keys()].filter(name => name.startsWith(prefix)).sort() };
      },
    };
    let syncA = new AutomaticReplicaSync(a, provider, 1, 600000, undefined, origin),
      syncB = new AutomaticReplicaSync(b, provider, 2, 600000, undefined, origin);
    const packets = (db: typeof left.db) => ({
      events: db.prepare("SELECT id,hex(payload) AS payload FROM replica_events ORDER BY id").all(),
      outbox: db.prepare("SELECT event_id FROM replica_outbox ORDER BY event_id").all(),
      checkpoint: db.prepare("SELECT hex(checkpoint) AS payload FROM replica_state").get(),
    });
    try {
      await syncB.start();
      await syncA.start();
      b.write(db => db.exec("INSERT INTO entries(title,extra)VALUES('original',x'00FF80')"));
      await syncB.flush();
      await syncA.flush();
      expect(left.db.prepare("SELECT title FROM entries").get()).toEqual({ title: "original" });
      expect(left.db.prepare("SELECT count(*) AS n FROM replica_unknown_state").get()).toEqual({
        n: 1n,
      });
      await syncA.stop();
      await syncB.stop();
      a.write(db => db.exec("UPDATE entries SET title='离线资料'"));
      b.write(db => db.exec("UPDATE entries SET title='older software offline'"));
      const originalA = packets(left.db),
        originalB = packets(right.db);
      const originalRules = left.db
        .prepare(
          "SELECT profile_hash,protocol_epoch,hex(material) AS material FROM replica_schema_versions ORDER BY profile_hash"
        )
        .all();
      a.close({ keepDatabase: true });
      await expect(
        ReplicaStore.open(
          left,
          configuration,
          policies,
          undefined,
          undefined,
          {},
          { protocolEpoch: 2, initialization: "resume" }
        )
      ).rejects.toThrow("REPLICA_PROTOCOL_EPOCH_MIGRATION_REQUIRED");
      a = await ReplicaStore.open(
        left,
        configuration,
        policies,
        undefined,
        undefined,
        {},
        { ...epoch2, initialization: "resume" }
      );
      expect(packets(left.db)).toEqual(originalA);
      expect(
        left.db
          .prepare(
            "SELECT profile_hash,protocol_epoch,hex(material) AS material FROM replica_schema_versions ORDER BY profile_hash"
          )
          .all()
      ).toEqual(originalRules);
      const unpublished = a
        .frames()
        .find(frame => JSON.parse(new TextDecoder().decode(frame)).id === "left#1");
      if (!unpublished) throw new Error("离线原始事件缺失");
      puts.length = 0;
      syncA = new AutomaticReplicaSync(a, provider, 1, 600000, undefined, origin);
      await syncA.start();
      expect(puts.filter(name => name.includes("/events/"))).toEqual([
        `${syncA.eventsRoot}${bytesHash(unpublished)}.bin`,
      ]);
      syncB = new AutomaticReplicaSync(b, provider, 2, 600000, undefined, origin);
      await expect(syncB.start()).rejects.toThrow("REPLICA_PROTOCOL_EPOCH_REQUIRED");
      expect(packets(right.db)).toEqual(originalB);
      await syncA.stop();
      await syncB.stop();
      const unknown = left.db.prepare("SELECT * FROM replica_unknown_state").all();
      a.close({ keepDatabase: true });
      left.db.exec("ALTER TABLE entries ADD COLUMN extra BLOB");
      left.db.exec(
        "CREATE TRIGGER fail_upgrade AFTER DELETE ON replica_unknown_state BEGIN INSERT INTO fail_child VALUES(404); END"
      );
      await expect(
        ReplicaStore.open(
          left,
          configuration,
          policies,
          undefined,
          undefined,
          {},
          { ...epoch2, previousProfiles: [previous], initialization: "resume" }
        )
      ).rejects.toThrow(/FOREIGN KEY|787/i);
      expect(left.db.prepare("SELECT * FROM replica_unknown_state").all()).toEqual(unknown);
      expect(packets(left.db)).toEqual(originalA);
      left.db.exec("DROP TRIGGER fail_upgrade");
      a = await ReplicaStore.open(
        left,
        configuration,
        policies,
        undefined,
        undefined,
        {},
        { ...epoch2, previousProfiles: [previous], initialization: "resume" }
      );
      expect(left.db.prepare("SELECT title,hex(extra) AS extra FROM entries").get()).toEqual({
        title: "离线资料",
        extra: "00FF80",
      });
      expect(left.db.prepare("SELECT count(*) AS n FROM replica_unknown_state").get()).toEqual({
        n: 0n,
      });
      expect(packets(left.db)).toEqual(originalA);
      syncA = new AutomaticReplicaSync(a, provider, 2, 600000, undefined, origin);
      await syncA.start();
      await syncA.stop();
      a.close({ keepDatabase: true });
      a = await ReplicaStore.open(
        left,
        configuration,
        policies,
        undefined,
        undefined,
        {},
        { ...epoch2, previousProfiles: [previous], initialization: "resume" }
      );
      puts.length = 0;
      syncA = new AutomaticReplicaSync(a, provider, 2, 600000, undefined, origin);
      await syncA.start();
      expect(puts).toEqual([]);
      expect(left.db.pragma("foreign_key_check")).toEqual([]);
      expect(left.db.pragma("integrity_check", { simple: true })).toBe("ok");
      const directory = resolve("../../output/replica-business/epoch-upgrade", randomUUID());
      mkdirSync(directory, { recursive: true });
      writeFileSync(resolve(directory, "left.db"), standaloneImage(left.db.serialize()));
      writeFileSync(resolve(directory, "right.db"), standaloneImage(right.db.serialize()));
      writeFileSync(
        resolve(directory, "expected.json"),
        JSON.stringify(
          {
            platform,
            originalA,
            originalB,
            title: "离线资料",
            extra: "00FF80",
            coldPuts: puts.length,
          },
          null,
          2
        )
      );
      console.info(`[stage5-epoch] ${directory}`);
    } finally {
      await syncA.stop();
      await syncB.stop();
      a.close();
      b.close();
    }
  });

import { expect, it, vi } from "vitest";
vi.mock("electron");
vi.mock("../../main/modules/video-note-index-queue");
import { ReplicaStore } from "@tau/database-replication/store";
import { AutomaticReplicaSync, bytesHash } from "@tau/database-replication/transport";
import { prepareReplicaRollupSource } from "@tau/database-replication/rollup-state";
import { publishReplicaRollup } from "@tau/database-replication/rollup-transfer";
import {
  readReplicaJoinSource,
  listReplicaRollupManifests,
} from "@tau/database-replication/rollup-join";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import replicaMetadataSql from "@tau/db-schema/schema/main/54_replication.sql?raw";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { importReplicaRollup } from "@tau/database-replication/rollup-import";
import { standaloneImage } from "@tau/database-replication/physical";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

function objects() {
  const values = new Map<string, Uint8Array>();
  return {
    values,
    async get(name: string) {
      return values.get(name)?.slice();
    },
    async putImmutable(name: string, bytes: Uint8Array) {
      const saved = values.get(name);
      if (saved && bytesHash(saved) !== bytesHash(bytes)) throw new Error("immutable conflict");
      values.set(name, bytes.slice());
    },
    async list(prefix: string) {
      return { names: [...values.keys()].filter(name => name.startsWith(prefix)).sort() };
    },
  };
}

it("普通加入不把并发滚动状态任选其一；完整合并水位出现后选择新材料，旧代次不读取新轨道", async () => {
  const left = new ReplicaDriver(),
    right = new ReplicaDriver();
  const sql = "CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT)";
  left.db.exec(sql);
  right.db.exec(sql);
  const configuration = { source: "rollup-join", epoch: "epoch", actor: "left" },
    policies = { entries: {} },
    options = { protocolEpoch: 2, compatibleReadEpochs: [1] };
  const a = await ReplicaStore.open(
    left,
    configuration,
    policies,
    undefined,
    undefined,
    {},
    options
  );
  const b = await ReplicaStore.open(
    right,
    { ...configuration, actor: "right" },
    policies,
    a.checkpoint(),
    undefined,
    {},
    options
  );
  const poolA = objects(),
    poolB = objects(),
    merged = objects();
  const syncA = new AutomaticReplicaSync(a, poolA, 1, 600000),
    syncB = new AutomaticReplicaSync(b, poolB, 1, 600000),
    syncMerged = new AutomaticReplicaSync(a, merged, 1, 600000);
  const origin = {
    sourceId: configuration.source,
    epoch: configuration.epoch,
    profileHash: a.profile.hash,
    schemaRevision: 1,
  };
  try {
    a.write(db => db.exec("INSERT INTO entries(title)VALUES('left')"));
    b.write(db => db.exec("INSERT INTO entries(title)VALUES('right')"));
    await syncA.start();
    await syncA.stop();
    await syncB.start();
    await syncB.stop();
    const first = await publishReplicaRollup(poolA, await prepareReplicaRollupSource(a, 1));
    const second = await publishReplicaRollup(poolB, await prepareReplicaRollupSource(b, 1));
    expect(first.manifest.covered).toEqual({ left: "1" });
    expect(second.manifest.covered).toEqual({ right: "1" });
    for (const provider of [poolA, poolB])
      for (const [name, bytes] of provider.values) await merged.putImmutable(name, bytes);
    await expect(readReplicaJoinSource(merged, origin, a.profile, 1, 2)).rejects.toThrow(
      "REPLICA_ROLLUP_WAITING"
    );
    await syncMerged.start();
    await syncMerged.stop();
    expect(left.db.prepare("SELECT title FROM entries ORDER BY title").all()).toEqual([
      { title: "left" },
      { title: "right" },
    ]);
    const joined = await publishReplicaRollup(merged, await prepareReplicaRollupSource(a, 1));
    const selected = await readReplicaJoinSource(merged, origin, a.profile, 1, 2);
    if (!("rollup" in selected)) throw new Error("没有选择完整滚动材料");
    expect(selected.rollup.id).toBe(joined.id);
    expect(selected.rollup.manifest.covered).toEqual({ left: "1", right: "1" });
    const metadataUpgrade = await readReplicaJoinSource(merged, origin, a.profile, 2, 2);
    if (!("rollup" in metadataUpgrade)) throw new Error("本机元数据升级不能绕过已有滚动原件");
    expect(metadataUpgrade.rollup.id).toBe(joined.id);
    const legacy = await readReplicaJoinSource(
      {
        get: merged.get,
        async list() {
          throw new Error("旧代次不能读取滚动轨道");
        },
      },
      origin,
      a.profile,
      1,
      1
    );
    expect("rollup" in legacy).toBe(false);
    await expect(
      listReplicaRollupManifests(
        {
          ...merged,
          async list() {
            return { names: ["outside/manifests/" + "a".repeat(64) + ".json"] };
          },
        },
        { source: configuration.source, epoch: configuration.epoch, protocolEpoch: 2 }
      )
    ).rejects.toThrow("REPLICA_ROLLUP_INVALID");
    await expect(
      listReplicaRollupManifests(
        { get: merged.get },
        { source: configuration.source, epoch: configuration.epoch, protocolEpoch: 2 }
      )
    ).rejects.toThrow("REPLICA_ROLLUP_DISCOVERY_UNAVAILABLE");
  } finally {
    await syncA.stop();
    await syncB.stop();
    await syncMerged.stop();
    a.close();
    b.close();
  }
});

it("桌面普通宿主从已裁剪原基线分片的滚动材料首次加入，沿原连接保留实际原事件", async () => {
  const { DesktopReplicaHost } = await import("../../main/modules/database-replication/host");
  const source = new ReplicaDriver(),
    target = new ReplicaDriver();
  const sql = "CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT)";
  source.db.exec(sql);
  target.db.exec(sql);
  target.db.exec(replicaMetadataSql);
  const configuration = { source: "host-rollup-join", epoch: "epoch", actor: "writer" },
    policies = { entries: {} },
    options = { protocolEpoch: 2, compatibleReadEpochs: [1] };
  const store = await ReplicaStore.open(
    source,
    configuration,
    policies,
    undefined,
    undefined,
    {},
    options
  );
  const provider = objects(),
    sync = new AutomaticReplicaSync(store, provider, 1, 600000),
    host = new DesktopReplicaHost(() => undefined);
  try {
    store.write(db => db.exec("INSERT INTO entries(title)VALUES('原字节')"));
    await sync.start();
    await sync.stop();
    const rollup = await publishReplicaRollup(provider, await prepareReplicaRollupSource(store, 1));
    for (const name of provider.values.keys())
      if (name.includes("/checkpoint-parts/")) provider.values.delete(name);
    host.register("data.db", {
      configuration: { ...configuration, actor: "joined" },
      schemaRevision: 1,
      join: true,
      provider: async () => provider,
      policies: () => policies,
      storeOptions: options,
    });
    const opened = await host.open("data.db", target.db, {
      databaseName: "data.db",
      connectionId: "rollup",
    });
    expect(opened.prepare("SELECT title FROM entries").all()).toEqual([{ title: "原字节" }]);
    expect(
      target.db.prepare("SELECT id,hex(payload) AS bytes FROM replica_events ORDER BY id").all()
    ).toEqual(
      source.db.prepare("SELECT id,hex(payload) AS bytes FROM replica_events ORDER BY id").all()
    );
    expect(target.db.prepare("SELECT manifest_hash FROM replica_rollup_state").get()).toEqual({
      manifest_hash: rollup.id,
    });
    expect(target.db.prepare("SELECT actor_id FROM replica_state").get()).toEqual({
      actor_id: "joined",
    });
    expect(target.db.pragma("foreign_key_check")).toEqual([]);
  } finally {
    await host.close("data.db");
    await sync.stop();
    store.close();
    if (target.db.open) target.close();
  }
});

for (const platform of ["node", "wasm"] as const)
  it(`${platform}滚动原包携带实际使用的中间规则原件，空目标冷恢复后继续接纳旧端增量`, async () => {
    const runtime = platform === "wasm" ? await WasmReplicaRuntime.create() : undefined;
    const drivers = Array.from({ length: 3 }, () =>
      runtime ? runtime.open() : new ReplicaDriver()
    );
    const [current, middle, target] = drivers;
    if (!current || !middle || !target) throw new Error("隔离端缺失");
    const base = "CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT)";
    for (const driver of drivers) driver.db.exec(base);
    const policies = { entries: {} },
      options = { protocolEpoch: 2, compatibleReadEpochs: [1] },
      configuration = {
        source: `rollup-schema-closure-${platform}`,
        epoch: "epoch",
        actor: "current",
      };
    let newer = await ReplicaStore.open(
      current,
      configuration,
      policies,
      undefined,
      undefined,
      {},
      options
    );
    const previous = newer.profile,
      checkpoint = newer.checkpoint();
    let older = await ReplicaStore.open(
      middle,
      { ...configuration, actor: "middle" },
      policies,
      checkpoint,
      undefined,
      {},
      options
    );
    newer.close({ keepDatabase: true });
    older.close({ keepDatabase: true });
    middle.db.exec("ALTER TABLE entries ADD COLUMN payload BLOB");
    const added =
      "ALTER TABLE entries ADD COLUMN payload BLOB;ALTER TABLE entries ADD COLUMN flag TEXT NOT NULL DEFAULT 'current'";
    current.db.exec(added);
    target.db.exec(added);
    const resumed = { ...options, previousProfiles: [previous], initialization: "resume" as const };
    newer = await ReplicaStore.open(
      current,
      configuration,
      policies,
      undefined,
      undefined,
      {},
      resumed
    );
    older = await ReplicaStore.open(
      middle,
      { ...configuration, actor: "middle" },
      policies,
      undefined,
      undefined,
      {},
      resumed
    );
    const provider = objects(),
      sync = new AutomaticReplicaSync(newer, provider, 3, 600000, undefined, {
        schemaRevision: 1,
        profile: previous.hash,
      });
    let joined: ReplicaStore | undefined;
    try {
      older.write(db => db.exec("INSERT INTO entries(title,payload)VALUES('中间原包',x'00FF80')"));
      const material = await older.schemaMaterial();
      newer.acceptSchema({
        protocolEpoch: 2,
        schemaRevision: 2,
        profileHash: older.profile.hash,
        material,
      });
      for (const bytes of older.frames()) await newer.receive(bytes);
      newer.reconcile();
      newer.write(db => db.exec("UPDATE entries SET flag='当前端专属'"));
      await sync.start();
      await sync.stop();
      const rollup = await publishReplicaRollup(
        provider,
        await prepareReplicaRollupSource(newer, 3)
      );
      joined = await importReplicaRollup({
        driver: target,
        configuration: { ...configuration, actor: "joined" },
        policies,
        options: { ...options, previousProfiles: [previous] },
        schemaRevision: 4,
        rollup,
      });
      expect(
        target.db.prepare("SELECT title,hex(payload) AS payload,flag FROM entries").all()
      ).toEqual([{ title: "中间原包", payload: "00FF80", flag: "当前端专属" }]);
      expect(
        target.db
          .prepare(
            "SELECT profile_hash,protocol_epoch,schema_revision,hex(material) AS material FROM replica_schema_versions ORDER BY profile_hash"
          )
          .all()
      ).toEqual(
        current.db
          .prepare(
            "SELECT profile_hash,protocol_epoch,schema_revision,hex(material) AS material FROM replica_schema_versions ORDER BY profile_hash"
          )
          .all()
      );
      joined.close({ keepDatabase: true });
      joined = await ReplicaStore.open(
        target,
        { ...configuration, actor: "joined" },
        policies,
        undefined,
        undefined,
        {},
        resumed
      );
      older.write(db => db.exec("UPDATE entries SET title='续接中间原包'"));
      for (const bytes of older.frames()) await joined.receive(bytes);
      joined.reconcile();
      expect(
        target.db.prepare("SELECT title,hex(payload) AS payload,flag FROM entries").all()
      ).toEqual([{ title: "续接中间原包", payload: "00FF80", flag: "当前端专属" }]);
      expect(joined.peerPosition().settled).toBe(true);
      const packets = new Map<string, string>();
      for (const driver of [current, middle])
        for (const row of driver.db
          .prepare("SELECT id,hex(payload) AS bytes FROM replica_events")
          .all() as { id: string; bytes: string }[])
          packets.set(row.id, row.bytes);
      expect(
        target.db.prepare("SELECT id,hex(payload) AS bytes FROM replica_events ORDER BY id").all()
      ).toEqual(
        [...packets]
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([id, bytes]) => ({ id, bytes }))
      );
      expect(
        middle.db.prepare("SELECT event_id FROM replica_outbox ORDER BY event_id").all()
      ).toEqual([{ event_id: "middle#1" }, { event_id: "middle#2" }]);
      expect(target.db.pragma("foreign_key_check")).toEqual([]);
      const directory = resolve("../../output/replica-business/rollup-schema", randomUUID());
      mkdirSync(directory, { recursive: true });
      for (const [name, driver] of [
        ["source", current],
        ["middle", middle],
        ["joined", target],
      ] as const)
        writeFileSync(resolve(directory, `${name}.db`), standaloneImage(driver.db.serialize()));
      writeFileSync(resolve(directory, "manifest.json"), JSON.stringify(rollup.manifest, null, 2));
      console.log(`[rollup-schema] ${directory}`);
    } finally {
      await sync.stop();
      newer.close({ keepDatabase: true });
      older.close({ keepDatabase: true });
      joined?.close({ keepDatabase: true });
      for (const driver of drivers) driver.close();
    }
  });

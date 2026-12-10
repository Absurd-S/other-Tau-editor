import { receiveReplicaCheckpointRow } from "@tau/database-replication/large-field-transport";
import { expect, it, vi } from "vitest";
vi.mock("electron");
vi.mock("../../main/modules/video-note-index-queue");
import { ReplicaStore } from "@tau/database-replication/store";
import { AutomaticReplicaSync, bytesHash } from "@tau/database-replication/transport";
import { ReplicaRollupMaintenance } from "@tau/database-replication/rollup-maintenance";
import { openDesktopReplicaRollupSnapshot } from "../../main/modules/database-replication/rollup-snapshot";
import { prepareReplicaRollupSource } from "@tau/database-replication/rollup-state";
import {
  publishReplicaRollup,
  replicaRollupObjectRoot,
} from "@tau/database-replication/rollup-transfer";
import {
  readReplicaJoinSource,
  listReplicaRollupManifests,
  cachedReplicaJoinRead,
} from "@tau/database-replication/rollup-join";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import replicaMetadataSql from "@tau/db-schema/schema/main/54_replication.sql?raw";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { importReplicaRollup } from "@tau/database-replication/rollup-import";
import { standaloneImage } from "@tau/database-replication/physical";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { receiveReplicaRollup } from "@tau/database-replication/rollup-receive";
import { replicaRollupBarrier } from "@tau/database-replication/rollup-installation";
import {
  canonicalJson,
  decodeReplicaPeerRecord,
  wrapReplicaPublicationFrame,
} from "@tau/db-schema/replication";

function objects() {
  const values = new Map<string, Uint8Array>();
  const puts: string[] = [];
  return {
    values,
    puts,
    async get(name: string) {
      return values.get(name)?.slice();
    },
    async putImmutable(name: string, bytes: Uint8Array) {
      const saved = values.get(name);
      if (saved && bytesHash(saved) !== bytesHash(bytes)) throw new Error("immutable conflict");
      values.set(name, bytes.slice());
      puts.push(name);
    },
    async list(prefix: string, after?: string) {
      const available = [...values.keys()]
        .filter(name => name.startsWith(prefix) && (!after || name > after))
        .sort();
      const names = available.slice(0, 128);
      return { names, next: available.length > names.length ? names.at(-1) : undefined };
    },
  };
}

for (const platform of ["node", "wasm"] as const)
  it(`${platform}旧库新增覆盖索引后，已裁剪原件冷重开不重发；离线新包及同序号的新编码仍上传`, async () => {
    const runtime = platform === "wasm" ? await WasmReplicaRuntime.create() : undefined,
      source = runtime ? runtime.open() : new ReplicaDriver(),
      target = runtime ? runtime.open() : new ReplicaDriver();
    const sql = "CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT)";
    source.db.exec(sql);
    target.db.exec(sql);
    source.db.exec("INSERT INTO entries(title)VALUES('原始基线')");
    const configuration = {
        source: `rollup-covered-${platform}`,
        epoch: "epoch",
        actor: "desktop",
      },
      policies = { entries: {} },
      options = { protocolEpoch: 2, compatibleReadEpochs: [1] };
    let a = await ReplicaStore.open(
        source,
        configuration,
        policies,
        undefined,
        undefined,
        {},
        options
      ),
      b = await ReplicaStore.open(
        target,
        { ...configuration, actor: "phone" },
        policies,
        a.checkpoint(),
        undefined,
        {},
        options
      );
    const provider = objects();
    let syncA = new AutomaticReplicaSync(a, provider, 1, 600000),
      syncB: AutomaticReplicaSync | undefined;
    const packets = () => ({
      events: target.db
        .prepare("SELECT id,hex(payload) AS payload FROM replica_events ORDER BY id")
        .all(),
      outbox: target.db.prepare("SELECT event_id FROM replica_outbox ORDER BY event_id").all(),
      checkpoint: target.db.prepare("SELECT hex(checkpoint) AS payload FROM replica_state").get(),
    });
    try {
      a.write(db => db.exec("INSERT INTO entries(title)VALUES('滚动已覆盖')"));
      await syncA.start();
      await syncA.stop();
      const archivedFrames = a.frames(),
        rollup = await publishReplicaRollup(provider, await prepareReplicaRollupSource(a, 1));
      const pruned = [...provider.values.keys()].filter(
        name => name.includes("/events/") || name.includes("/checkpoint-parts/")
      );
      expect(pruned.some(name => name.includes("/events/"))).toBe(true);
      expect(pruned.some(name => name.includes("/checkpoint-parts/"))).toBe(true);
      for (const name of pruned) provider.values.delete(name);
      b.write(db => db.exec("INSERT INTO entries(title)VALUES('离线待发')"));
      const offline = b.frames(),
        beforeUpgrade = packets();
      b.close({ keepDatabase: true });
      target.db.exec("DROP TABLE replica_rollup_frames");
      b = await ReplicaStore.open(
        target,
        { ...configuration, actor: "phone" },
        policies,
        undefined,
        undefined,
        {},
        { ...options, initialization: "resume" }
      );
      expect(packets()).toEqual(beforeUpgrade);
      syncB = new AutomaticReplicaSync(b, provider, 1, 600000);
      provider.puts.length = 0;
      await syncB.start();
      await syncB.stop();
      expect(provider.puts.filter(name => name.includes("/events/"))).toEqual(
        offline.map(frame => `${syncB?.eventsRoot}${bytesHash(frame)}.bin`)
      );
      expect(pruned.filter(name => provider.values.has(name))).toEqual([]);
      await syncA.start();
      await syncA.stop();
      await syncB.start();
      await syncB.stop();
      const stable = packets();
      a.close({ keepDatabase: true });
      b.close({ keepDatabase: true });
      a = await ReplicaStore.open(
        source,
        configuration,
        policies,
        undefined,
        undefined,
        {},
        { ...options, initialization: "resume" }
      );
      b = await ReplicaStore.open(
        target,
        { ...configuration, actor: "phone" },
        policies,
        undefined,
        undefined,
        {},
        { ...options, initialization: "resume" }
      );
      syncA = new AutomaticReplicaSync(a, provider, 1, 600000);
      syncB = new AutomaticReplicaSync(b, provider, 1, 600000);
      provider.puts.length = 0;
      await syncA.start();
      await syncA.stop();
      await syncB.start();
      await syncB.stop();
      expect(provider.puts).toEqual([]);
      expect(packets()).toEqual(stable);
      expect(pruned.filter(name => provider.values.has(name))).toEqual([]);
      const original = archivedFrames[0];
      if (!original) throw new Error("缺少实际已覆盖原包");
      const variant = wrapReplicaPublicationFrame(
        original,
        canonicalJson({ id: "late-publication", events: ["desktop#1"] })
      );
      expect(bytesHash(variant)).not.toBe(bytesHash(original));
      expect(await b.receive(variant)).toBe("known");
      b.reconcile();
      provider.puts.length = 0;
      syncB = new AutomaticReplicaSync(b, provider, 1, 600000);
      await syncB.start();
      await syncB.stop();
      expect(provider.puts.filter(name => name.includes("/events/"))).toEqual([
        `${syncB.eventsRoot}${bytesHash(variant)}.bin`,
      ]);
      expect(pruned.filter(name => provider.values.has(name))).toEqual([]);
      const part = rollup.manifest.parts.find(part => part.kind === "frames");
      if (!part) throw new Error("缺少实际原包页");
      const partBytes = provider.values.get(
        `${replicaRollupObjectRoot(rollup.manifest)}parts/${part.hash}.bin`
      );
      if (!partBytes) throw new Error("缺少实际原包字节");
      const index = target.db
        .prepare(
          "SELECT hex(manifest_hash) AS manifest,hex(encoding_hash) AS encoding FROM replica_rollup_frames ORDER BY encoding_hash"
        )
        .all();
      expect(() =>
        b.indexRollupPart({
          witness: { id: rollup.id, manifest: canonicalJson(rollup.manifest) },
          part,
          bytes: partBytes.slice(1),
        })
      ).toThrow("REPLICA_ROLLUP_INVALID");
      expect(
        target.db
          .prepare(
            "SELECT hex(manifest_hash) AS manifest,hex(encoding_hash) AS encoding FROM replica_rollup_frames ORDER BY encoding_hash"
          )
          .all()
      ).toEqual(index);
      const root = resolve(
        process.cwd(),
        process.env.TAU_REPLICA_EVAL_ARTIFACTS ?? "../../output/replica-business",
        "rollup-covered",
        randomUUID()
      );
      mkdirSync(root, { recursive: true });
      writeFileSync(resolve(root, `${platform}-source.sqlite`), source.db.serialize());
      writeFileSync(resolve(root, `${platform}-phone.sqlite`), target.db.serialize());
      writeFileSync(resolve(root, "manifest.json"), canonicalJson(rollup.manifest));
      for (const [i, frame] of archivedFrames.entries())
        writeFileSync(resolve(root, `archived-${i}.bin`), frame);
      writeFileSync(resolve(root, "variant.bin"), variant);
      console.info(`[rollup-covered] ${root}`);
    } finally {
      await syncA.stop();
      await syncB?.stop();
      a.close();
      b.close();
    }
  });

for (const platform of ["node", "wasm"] as const)
  it(`${platform}既有设备补齐滚动原包时保全离线队列，COMMIT失败不发布接纳回执，全部活跃设备确认同一材料才过屏障`, async () => {
    const runtime = platform === "wasm" ? await WasmReplicaRuntime.create() : undefined;
    const source = runtime ? runtime.open() : new ReplicaDriver(),
      target = runtime ? runtime.open() : new ReplicaDriver();
    const sql =
      "CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT);CREATE TABLE failure_parent(id INTEGER PRIMARY KEY);CREATE TABLE failure_child(id INTEGER REFERENCES failure_parent(id) DEFERRABLE INITIALLY DEFERRED)";
    source.db.exec(sql);
    target.db.exec(sql);
    const configuration = {
        source: `rollup-existing-${platform}`,
        epoch: "epoch",
        actor: "desktop",
      },
      policies = {
        entries: {},
        failure_parent: { scope: "local" as const },
        failure_child: { scope: "local" as const },
      },
      options = { protocolEpoch: 2, compatibleReadEpochs: [1] };
    const a = await ReplicaStore.open(
      source,
      configuration,
      policies,
      undefined,
      undefined,
      {},
      options
    );
    let b = await ReplicaStore.open(
      target,
      { ...configuration, actor: "phone" },
      policies,
      a.checkpoint(),
      undefined,
      {},
      options
    );
    const provider = objects(),
      syncA = new AutomaticReplicaSync(a, provider, 1, 600000);
    let syncB: AutomaticReplicaSync | undefined;
    const originals = (driver: typeof source) => ({
      events: driver.db
        .prepare("SELECT id,hex(payload) AS payload FROM replica_events ORDER BY id")
        .all() as { id: string; payload: string }[],
      outbox: driver.db.prepare("SELECT event_id FROM replica_outbox ORDER BY event_id").all(),
      checkpoint: driver.db.prepare("SELECT hex(checkpoint) AS payload FROM replica_state").get(),
    });
    try {
      a.write(db => db.exec("INSERT INTO entries(title)VALUES('已发布原件')"));
      b.write(db => db.exec("INSERT INTO entries(title)VALUES('手机离线原件')"));
      const offline = originals(target);
      await syncA.start();
      await syncA.stop();
      const rollup = await publishReplicaRollup(provider, await prepareReplicaRollupSource(a, 1)),
        witness = { id: rollup.id, manifest: canonicalJson(rollup.manifest) };
      expect(() => b.adoptRollup({ witness, schemaRevision: 1 })).toThrow("REPLICA_ROLLUP_WAITING");
      expect(b.rollupReceipt()).toBeUndefined();
      const part = rollup.manifest.parts.find(part => part.kind === "frames");
      if (!part) throw new Error("滚动材料缺少原事件");
      const partName = `${replicaRollupObjectRoot(rollup.manifest)}parts/${part.hash}.bin`,
        partBytes = provider.values.get(partName);
      if (!partBytes) throw new Error("原事件页不可读取");
      provider.values.delete(partName);
      await expect(receiveReplicaRollup(b, rollup, 1)).rejects.toThrow("REPLICA_ROLLUP_INVALID");
      expect(b.rollupReceipt()).toBeUndefined();
      expect(originals(target)).toEqual(offline);
      provider.values.set(partName, partBytes);
      target.db.exec(
        "CREATE TRIGGER fail_rollup AFTER INSERT ON replica_rollup_state BEGIN INSERT INTO failure_child VALUES(404); END"
      );
      await expect(receiveReplicaRollup(b, rollup, 1)).rejects.toThrow(/FOREIGN KEY|constraint/i);
      expect(b.rollupReceipt()).toBeUndefined();
      expect(originals(target).outbox).toEqual(offline.outbox);
      expect(originals(target).checkpoint).toEqual(offline.checkpoint);
      expect(target.db.prepare("SELECT title FROM entries ORDER BY title").all()).toEqual([
        { title: "已发布原件" },
        { title: "手机离线原件" },
      ]);
      const unconfirmed = decodeReplicaPeerRecord(
        b.preparePeerWatermark({ schemaRevision: 1, now: 42 })
      );
      expect(unconfirmed.kind === "watermark" && unconfirmed.rollup).toBeUndefined();
      target.db.exec("DROP TRIGGER fail_rollup");
      syncB = new AutomaticReplicaSync(b, provider, 1, 600000);
      await syncB.start();
      await syncB.stop();
      expect(b.rollupReceipt()).toEqual(witness);
      expect(originals(target).events).toEqual(
        [...originals(source).events, ...offline.events].sort((x, y) => x.id.localeCompare(y.id))
      );
      expect(originals(target).outbox).toEqual(offline.outbox);
      const position = decodeReplicaPeerRecord(
        b.preparePeerWatermark({ schemaRevision: 1, now: 43 })
      );
      expect(position.kind === "watermark" && position.rollup).toBe(witness.id);
      expect(position.kind === "watermark" && position.settled).toBe(false);
      b.close({ keepDatabase: true });
      b = await ReplicaStore.open(
        target,
        { ...configuration, actor: "phone" },
        policies,
        undefined,
        undefined,
        {},
        { ...options, initialization: "resume" }
      );
      expect(b.rollupReceipt()).toEqual(witness);
      expect(originals(target).outbox).toEqual(offline.outbox);
      await receiveReplicaRollup(a, rollup, 1);
      expect(replicaRollupBarrier(witness, rollup.manifest, b.peerView())).toBe(false);
      syncB = new AutomaticReplicaSync(b, provider, 1, 600000);
      await syncB.start();
      await syncB.stop();
      await syncA.start();
      await syncA.stop();
      await syncB.start();
      await syncB.stop();
      const view = a.peerView();
      expect(replicaRollupBarrier(witness, rollup.manifest, view)).toBe(true);
      for (const changed of [
        { ...view, verified: false },
        {
          ...view,
          devices: view.devices.map(device =>
            device.current
              ? device
              : {
                  ...device,
                  watermark: device.watermark
                    ? { ...device.watermark, rollup: undefined }
                    : undefined,
                }
          ),
        },
        {
          ...view,
          devices: view.devices.map(device =>
            device.current
              ? device
              : {
                  ...device,
                  watermark: device.watermark ? { ...device.watermark, settled: false } : undefined,
                }
          ),
        },
      ])
        expect(replicaRollupBarrier(witness, rollup.manifest, changed)).toBe(false);
      const stale = { ...rollup.manifest, covered: { ...rollup.manifest.covered, desktop: "0" } },
        staleBytes = canonicalJson(stale);
      expect(() =>
        b.adoptRollup({
          witness: { id: bytesHash(new TextEncoder().encode(staleBytes)), manifest: staleBytes },
          schemaRevision: 1,
        })
      ).toThrow("REPLICA_ROLLUP_WAITING");
      expect(b.rollupReceipt()).toEqual(witness);
      const root = resolve(
        process.cwd(),
        process.env.TAU_REPLICA_EVAL_ARTIFACTS ?? "../../output/replica-business",
        "rollup-receive",
        randomUUID()
      );
      mkdirSync(root, { recursive: true });
      writeFileSync(resolve(root, `${platform}-source.sqlite`), source.db.serialize());
      writeFileSync(resolve(root, `${platform}-phone.sqlite`), target.db.serialize());
      writeFileSync(resolve(root, "manifest.json"), witness.manifest);
      console.info(`[rollup-receive] ${root}`);
    } finally {
      await syncA.stop();
      await syncB?.stop();
      a.close();
      b.close();
    }
  });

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
    syncB = new AutomaticReplicaSync(b, poolB, 1, 600000);
  const maintenance = new ReplicaRollupMaintenance(a, merged, 1, policies, options, check =>
    openDesktopReplicaRollupSnapshot(a, policies, options, check)
  );
  const syncMerged = new AutomaticReplicaSync(
    a,
    merged,
    1,
    600000,
    undefined,
    undefined,
    undefined,
    context => maintenance.run(context)
  );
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
    await receiveReplicaRollup(a, first, 1);
    await receiveReplicaRollup(b, second, 1);
    expect(first.manifest.covered).toEqual({ left: "1" });
    expect(second.manifest.covered).toEqual({ right: "1" });
    for (const provider of [poolA, poolB])
      for (const [name, bytes] of provider.values) await merged.putImmutable(name, bytes);
    // 两个独立存储各自已经裁剪事件，此时不能依赖普通事件目录修复并发分支。
    for (const name of merged.values.keys())
      if (name.includes("/events/")) merged.values.delete(name);
    await expect(readReplicaJoinSource(merged, origin, a.profile, 1, 2)).rejects.toThrow(
      "REPLICA_ROLLUP_WAITING"
    );
    await syncMerged.start();
    await syncMerged.stop();
    expect(left.db.prepare("SELECT title FROM entries ORDER BY title").all()).toEqual([
      { title: "left" },
      { title: "right" },
    ]);
    const joined = a.rollupReceipt();
    expect(joined?.id).not.toBe(first.id);
    const selected = await readReplicaJoinSource(merged, origin, a.profile, 1, 2);
    if (!("rollup" in selected)) throw new Error("没有选择完整滚动材料");
    expect(selected.rollup.id).toBe(joined?.id);
    expect(selected.rollup.manifest.covered).toEqual({ left: "1", right: "1" });
    const metadataUpgrade = await readReplicaJoinSource(merged, origin, a.profile, 2, 2);
    if (!("rollup" in metadataUpgrade)) throw new Error("本机元数据升级不能绕过已有滚动原件");
    expect(metadataUpgrade.rollup.id).toBe(joined?.id);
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
    // 元数据版号可独立升级。旧端仍应在尚未读完长清单时发布及接收普通修改。
    const prefix = `${replicaRollupObjectRoot(first.manifest)}manifests/`;
    for (let revision = 2; revision <= 258; revision++) {
      const bytes = new TextEncoder().encode(
        canonicalJson({ ...first.manifest, schemaRevision: revision })
      );
      await merged.putImmutable(`${prefix}${bytesHash(bytes)}.json`, bytes);
    }
    b.write(db => db.exec("INSERT INTO entries(title)VALUES('long-list')"));
    const reopened = new AutomaticReplicaSync(b, merged, 1, 600000);
    try {
      await reopened.start();
      expect(b.rollupReceipt()?.id).toBe(second.id);
      const outbound = b.frames().at(-1)!;
      expect(merged.values.has(`${reopened.eventsRoot}${bytesHash(outbound)}.bin`)).toBe(true);
      await syncMerged.start();
      expect(left.db.prepare("SELECT title FROM entries WHERE title='long-list'").get()).toEqual({
        title: "long-list",
      });
      for (let round = 0; round < 25 && b.rollupReceipt()?.id !== joined?.id; round++)
        await reopened.flush();
      expect(b.rollupReceipt()?.id).toBe(joined?.id);
      await syncMerged.stop();
    } finally {
      await reopened.stop();
    }
    const schemaRoot = `${syncMerged.libraryRoot}schema/epoch-2/`;
    const oldCode = { ...origin };
    merged.values.set(`${schemaRoot}3/${"a".repeat(64)}.json`, new TextEncoder().encode("{}"));
    await expect(readReplicaJoinSource(merged, oldCode, a.profile, 1, 2)).rejects.toThrow(
      "REPLICA_PROFILE_CHANGED"
    );
  } finally {
    await syncA.stop();
    await syncB.stop();
    await syncMerged.stop();
    a.close();
    b.close();
  }
});

it("分页列举超过一代的滚动清单时保持完整，重试加入复用完整页并重新取回损坏副本", async () => {
  const scope = { source: "paged", epoch: "epoch", protocolEpoch: 2 };
  const prefix = `${replicaRollupObjectRoot(scope)}manifests/`;
  const names = Array.from(
    { length: 257 },
    (_, index) => prefix + index.toString(16).padStart(64, "0") + ".json"
  );
  const pages = await listReplicaRollupManifests(
    {
      get: async () => undefined,
      list: async (_prefix, after) =>
        after ? { names: names.slice(256) } : { names: names.slice(0, 256), next: "next" },
    },
    scope
  );
  expect(pages).toEqual(names);
  const storage = new Map<string, Uint8Array>();
  const cache = {
    read: async (hash: string) => storage.get(hash),
    write: async (hash: string, bytes: Uint8Array) => {
      storage.set(hash, Uint8Array.from(bytes));
    },
  };
  const first = Uint8Array.of(1),
    second = Uint8Array.of(2);
  const key = (bytes: Uint8Array) => "root/checkpoint-parts/" + bytesHash(bytes) + ".bin";
  const reads: string[] = [];
  let offline = true;
  const fetch = async (name: string) => {
    reads.push(name);
    if (name === key(second) && offline) throw Error("offline");
    return name === key(first) ? first : second;
  };
  const initial = cachedReplicaJoinRead(fetch, cache);
  await initial(key(first));
  await expect(initial(key(second))).rejects.toThrow("offline");
  offline = false;
  const resumed = cachedReplicaJoinRead(fetch, cache);
  expect(await resumed(key(first))).toEqual(first);
  expect(await resumed(key(second))).toEqual(second);
  expect(reads.filter(name => name === key(first))).toHaveLength(1);
  storage.set(bytesHash(first), second);
  expect(await resumed(key(first))).toEqual(first);
  expect(reads.filter(name => name === key(first))).toHaveLength(2);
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
    const successor = `${sync.libraryRoot}schema/epoch-2/2/${"c".repeat(64)}.json`;
    let upgradeDuringDownload = true;
    host.register("data.db", {
      configuration: { ...configuration, actor: "joined" },
      schemaRevision: 1,
      join: true,
      provider: async () => ({
        ...provider,
        async get(name) {
          if (upgradeDuringDownload && name.includes("/rollups/parts/")) {
            upgradeDuringDownload = false;
            provider.values.set(successor, new Uint8Array());
          }
          return provider.get(name);
        },
      }),
      policies: () => policies,
      storeOptions: options,
    });
    await expect(
      host.open("data.db", target.db, {
        databaseName: "data.db",
        connectionId: "older-join",
      })
    ).rejects.toThrow("REPLICA_PROFILE_CHANGED");
    expect(target.db.prepare("SELECT title FROM entries").all()).toEqual([]);
    expect(target.db.prepare("SELECT actor_id FROM replica_state").all()).toEqual([]);
    provider.values.delete(successor);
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
      const directory = resolve(
        process.env.TAU_REPLICA_EVAL_ARTIFACTS ?? "../../output/replica-business",
        "rollup-schema",
        randomUUID()
      );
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

for (const epoch of [2, 3])
  for (const grouped of [false, true])
    it(`epoch ${epoch} ${grouped ? "发布组" : "单事务"}唯一约束裁决推进水位，滚动恢复后迟到原包可让落选附件成为当前引用`, async () => {
      const wasm = await WasmReplicaRuntime.create();
      const drivers = [
        grouped ? wasm.open() : new ReplicaDriver(),
        new ReplicaDriver(),
        new ReplicaDriver(),
        grouped ? new ReplicaDriver() : wasm.open(),
      ];
      for (const driver of drivers)
        driver.db.exec(
          "CREATE TABLE assets(id TEXT PRIMARY KEY NOT NULL);CREATE TABLE slots(id TEXT PRIMARY KEY NOT NULL,lane TEXT NOT NULL UNIQUE,alias TEXT NOT NULL UNIQUE,asset TEXT REFERENCES assets(id),payload TEXT)"
        );
      drivers[0]!.db.exec("INSERT INTO assets VALUES('left'),('right')");
      const configuration = { source: "constraint-rollup", epoch: "e", actor: "a" };
      const options = {
        protocolEpoch: epoch,
        localRoots: { read: () => ({ complete: true, roots: [] }) },
      };
      const peers: ReplicaStore[] = [];
      try {
        const a = await ReplicaStore.open(
          drivers[0]!,
          configuration,
          {},
          undefined,
          undefined,
          {},
          options
        );
        peers.push(a);
        const checkpoint = a.checkpoint();
        for (const [index, actor] of ["b", "0"].entries())
          peers.push(
            await ReplicaStore.open(
              drivers[index + 1]!,
              { ...configuration, actor },
              {},
              checkpoint,
              undefined,
              {},
              options
            )
          );
        const b = peers[1]!,
          early = peers[2]!;
        a.write(db =>
          db.exec(
            "INSERT INTO slots(id,lane,alias,asset) VALUES('winner','main','unique-a','left')"
          )
        );
        const payload = epoch === 3 ? "\uFEFF" + "大".repeat(800000) + "\0" : "legacy";
        const expectedHash = createHash("sha256").update(payload).digest("hex");
        b.write(db =>
          db.prepare("INSERT INTO slots VALUES('loser','main','unique-b','right',?)").run(payload)
        );
        if (epoch === 3)
          for (const row of b.driver.db
            .prepare("SELECT kind,lower(hex(hash)) AS hash,bytes FROM replica_field_objects")
            .all() as { kind: "roots" | "pages" | "chunks"; hash: string; bytes: Uint8Array }[])
            a.writeFieldObject(row.kind, row.hash, row.bytes);
        early.write(db =>
          db.exec(
            "INSERT INTO slots(id,lane,alias,asset) VALUES('earlier','spare','unique-a',NULL)"
          )
        );
        const original = b.frames()[0]!;
        const frame = grouped
          ? wrapReplicaPublicationFrame(original, canonicalJson({ id: "group-b", events: ["b#1"] }))
          : original;
        expect(await a.receive(frame)).toBe("known");
        a.reconcile();
        expect(a.outcomes()).toContainEqual(
          expect.objectContaining({
            event: "b#1",
            status: "conflict",
            reason: "SQLITE_CONSTRAINT_UNIQUE",
          })
        );
        expect(a.peerPosition()).toMatchObject({ settled: true, applied: { a: "1", b: "1" } });
        const assertProtected = (store: ReplicaStore) => {
          const roots = store.retentionRoots("assets");
          expect(roots.complete).toBe(true);
          const values = roots.roots.map(ref => store.logicalRow(ref)?.fields.id?.value);
          expect(values).toContainEqual({
            kind: "values",
            values: [{ kind: "text", value: "right" }],
          });
        };
        assertProtected(a);
        a.receivePeer(
          a.preparePeerWatermark({ schemaRevision: 1, now: 1, publishedSequence: "1" })
        );
        const rollup = await publishReplicaRollup(
          objects(),
          await prepareReplicaRollupSource(a, 1)
        );
        const joined = await importReplicaRollup({
          driver: drivers[3]!,
          configuration: { ...configuration, actor: "new" },
          policies: {},
          options,
          schemaRevision: 1,
          rollup,
        });
        peers.push(joined);
        expect(joined.outcomes()).toEqual(a.outcomes());
        expect(joined.frames().map(bytesHash)).toContain(bytesHash(frame));
        assertProtected(joined);
        for (const store of [a, joined]) {
          expect(await store.receive(early.frames()[0]!)).toBe("known");
          store.reconcile();
          expect(
            store.driver.db.prepare("SELECT asset FROM slots WHERE lane='main'").pluck().get()
          ).toBe("right");
          const bytes = store.driver.db
            .prepare("SELECT CAST(payload AS BLOB) FROM slots WHERE lane='main'")
            .pluck()
            .get() as Uint8Array;
          expect(createHash("sha256").update(bytes).digest("hex")).toBe(expectedHash);
          expect(store.peerPosition().settled).toBe(true);
        }
      } finally {
        for (const store of peers) store.close();
        for (const driver of drivers) if (driver.db.open) driver.close();
      }
    });

it("epoch3 大字段缺页后继续收独立事件并在缺页到齐后推进水位，原基线闭包可重建", async () => {
  const cloud = objects();
  const options = { protocolEpoch: 3, compatibleReadEpochs: [1, 2] },
    policies = { entries: {} };
  const scope = { source: "large-field-test", epoch: "main", actor: "writer" };
  const schema = "CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT NOT NULL)";
  const da = new ReplicaDriver(),
    db = new ReplicaDriver(),
    dc = new ReplicaDriver();
  for (const d of [da, db, dc]) d.db.exec(schema);
  da.db.prepare("INSERT INTO entries(title) VALUES(?)").run("seed-" + "L".repeat(17 * 1024 * 1024));
  const a = await ReplicaStore.open(da, scope, policies, undefined, undefined, {}, options);
  const syncA = new AutomaticReplicaSync(a, cloud, 1, 600000);
  let b: ReplicaStore | undefined,
    c: ReplicaStore | undefined,
    syncB: AutomaticReplicaSync | undefined,
    syncC: AutomaticReplicaSync | undefined;
  try {
    await syncA.start();
    await syncA.stop();
    const origin = {
      sourceId: scope.source,
      epoch: scope.epoch,
      profileHash: a.profile.hash,
      schemaRevision: 1,
    };
    const checkpoint = async () => {
      const material = await readReplicaJoinSource(cloud, origin, a.profile, 1, 3);
      if ("rollup" in material) throw Error("unexpected archive");
      return material;
    };
    b = await ReplicaStore.open(
      db,
      { ...scope, actor: "reader" },
      policies,
      await checkpoint(),
      undefined,
      {},
      options
    );
    c = await ReplicaStore.open(
      dc,
      { ...scope, actor: "independent" },
      policies,
      await checkpoint(),
      undefined,
      {},
      options
    );
    expect(db.db.prepare("SELECT length(title) AS n FROM entries").pluck().get()).toBe(
      BigInt(17 * 1024 * 1024 + 5)
    );
    const baselineChunk = [...cloud.values].find(([name]) => name.includes("/fields/chunks/"))!;
    cloud.values.delete(baselineChunk[0]);
    const reopened = new AutomaticReplicaSync(a, cloud, 1, 600000);
    try {
      await reopened.start();
    } finally {
      await reopened.stop();
    }
    expect(bytesHash(cloud.values.get(baselineChunk[0])!)).toBe(bytesHash(baselineChunk[1]));
    cloud.puts.length = 0;
    const text = "🙂".repeat(270000) + "last";
    a.write(d => d.prepare("INSERT INTO entries(title) VALUES(?)").run(text));
    await syncA.start();
    await syncA.stop();
    const event = cloud.puts.findIndex(name => name.includes("/epoch-3/events/"));
    const root = cloud.puts.findIndex(name => name.includes("/fields/roots/"));
    expect(root).toBeGreaterThan(cloud.puts.findIndex(name => name.includes("/fields/chunks/")));
    expect(event).toBeGreaterThan(root);
    const missing = cloud.puts.find(name => name.includes("/fields/chunks/"))!;
    const bytes = cloud.values.get(missing)!;
    cloud.values.delete(missing);
    c.write(d => d.exec("INSERT INTO entries(title)VALUES('independent')"));
    syncC = new AutomaticReplicaSync(c, cloud, 1, 600000);
    await syncC.start();
    await syncC.stop();
    const firstFrame = cloud.puts[event]!;
    const independentFrame = cloud.puts.find(
      name => name.includes("/epoch-3/events/") && name !== firstFrame
    )!;
    let failOnce = true;
    const cursors: (string | undefined)[] = [];
    syncB = new AutomaticReplicaSync(
      b,
      {
        ...cloud,
        async changes(_, cursor) {
          cursors.push(cursor);
          if (cursor === undefined) return { names: [firstFrame], cursor: "first", hasMore: true };
          if (cursor === "first")
            return { names: [independentFrame], cursor: "second", hasMore: true };
          if (cursor === "second" && failOnce) {
            failOnce = false;
            throw Error("connection interrupted");
          }
          return { names: [], cursor: "end", hasMore: false };
        },
      },
      1,
      600000
    );
    await expect(syncB.start()).rejects.toThrow("connection interrupted");
    await syncB.flush();
    expect(cursors.filter(cursor => cursor === undefined)).toHaveLength(2);
    expect(syncB.status.phase).toBe("waiting");
    expect(
      db.db.prepare("SELECT count(*) FROM entries WHERE title='independent'").pluck().get()
    ).toBe(1n);
    expect(db.db.prepare("SELECT count(*) FROM entries WHERE title=?").pluck().get(text)).toBe(0n);
    expect(b.peerPosition().applied.writer).toBeUndefined();
    cloud.values.set(missing, bytes);
    await syncB.flush();
    expect(db.db.prepare("SELECT count(*) FROM entries WHERE title=?").pluck().get(text)).toBe(1n);
    expect(b.peerPosition().applied.writer).toBe("1");
  } finally {
    await syncA.stop();
    await syncB?.stop();
    await syncC?.stop();
    a.close();
    if (b) b.close();
    else db.close();
    if (c) c.close();
    else dc.close();
  }
}, 120000);

for (const epoch of [2, 3])
  it(`epoch ${epoch} 的大字段滚动原件可导入 epoch 3 并完整重放，旧回执无权裁剪新轨道`, async () => {
    const provider = objects();
    const wasm = await WasmReplicaRuntime.create();
    const primary = new ReplicaDriver(),
      target = wasm.open();
    const sql = "CREATE TABLE entries(id TEXT PRIMARY KEY NOT NULL,payload BLOB NOT NULL)";
    for (const driver of [primary, target]) driver.db.exec(sql);
    const before = Buffer.alloc(1100000, 0x25),
      after = Buffer.alloc(1200000, 0x91);
    primary.db.prepare("INSERT INTO entries VALUES('article',?)").run(before);
    const a = await ReplicaStore.open(
      primary,
      { source: "field-archive", epoch: "scope", actor: "a" },
      {},
      undefined,
      undefined,
      {},
      { protocolEpoch: epoch, compatibleReadEpochs: epoch === 3 ? [2] : [] }
    );
    let b: ReplicaStore | undefined;
    try {
      a.write(db => db.prepare("UPDATE entries SET payload=?").run(after));
      const original = a.frames()[0]!;
      a.receivePeer(a.preparePeerWatermark({ schemaRevision: 1, publishedSequence: "1", now: 1 }));
      const rollup = await publishReplicaRollup(provider, await prepareReplicaRollupSource(a, 1));
      b = await importReplicaRollup({
        driver: target,
        configuration: { ...a.configuration, actor: "b" },
        policies: {},
        options: { protocolEpoch: 3, compatibleReadEpochs: [2] },
        schemaRevision: 1,
        rollup,
      });
      expect(b.protocolEpoch).toBe(3);
      expect(b.frames().map(bytesHash)).toContain(bytesHash(original));
      expect(
        bytesHash(target.db.prepare("SELECT payload FROM entries").pluck().get() as Uint8Array)
      ).toBe(bytesHash(after));
      expect(b.checkpoint().rows).toEqual(a.checkpoint().rows);
      if (epoch === 2) expect(b.rollupReceipt()).toBeUndefined();
      else expect(b.rollupReceipt()?.id).toBe(rollup.id);
      b.assertOriginalReplay();
    } finally {
      b?.close();
      if (target.db.open) target.close();
      a.close();
    }
  });

it("空 epoch3 设备仅从已裁剪的 epoch2 Rollup 恢复，升级后读到新原件且不复写旧轨", async () => {
  const cloud = objects();
  const scope = { source: "epoch2-archive-only", epoch: "main", actor: "retained" };
  const policies = { entries: {} },
    old = { protocolEpoch: 2, compatibleReadEpochs: [1] },
    latest = { protocolEpoch: 3, compatibleReadEpochs: [1, 2] };
  const source = new ReplicaDriver(),
    target = new ReplicaDriver(),
    recovered = new ReplicaDriver();
  for (const d of [source, target, recovered])
    d.db.exec("CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT)");
  source.db.exec("INSERT INTO entries(title)VALUES('anchor')");
  const oldStore = await ReplicaStore.open(source, scope, policies, undefined, undefined, {}, old);
  const oldSync = new AutomaticReplicaSync(oldStore, cloud, 1, 600000);
  const origin = {
    sourceId: scope.source,
    epoch: scope.epoch,
    profileHash: oldStore.profile.hash,
    schemaRevision: 1,
  };
  let joined: ReplicaStore | undefined,
    latestJoin: ReplicaStore | undefined,
    freshSync: AutomaticReplicaSync | undefined;
  const large = "legacy-" + "x".repeat(1024 * 1024 + 21);
  try {
    oldStore.write(db => db.prepare("INSERT INTO entries(title)VALUES(?)").run(large));
    await oldSync.start();
    await oldSync.stop();
    const original = await publishReplicaRollup(
      cloud,
      await prepareReplicaRollupSource(oldStore, 1)
    );
    for (const name of cloud.values.keys())
      if (name.includes("/events/") || name.includes("/checkpoint-parts/"))
        cloud.values.delete(name);
    cloud.puts.length = 0;
    const select = async () => {
      const source = await readReplicaJoinSource(
        cloud,
        origin,
        oldStore.profile,
        1,
        3,
        undefined,
        [1, 2]
      );
      if (!("rollup" in source)) throw Error("旧轨已裁剪，必须使用可恢复的完整归档");
      return source;
    };
    // 兼容读必须从原轨取回原件，换路径存放同一旧清单不能成为新代次见证。
    const alias =
      replicaRollupObjectRoot({ ...scope, protocolEpoch: 3 }) +
      "manifests/" +
      original.id +
      ".json";
    cloud.values.set(
      alias,
      cloud.values.get(
        replicaRollupObjectRoot(original.manifest) + "manifests/" + original.id + ".json"
      )!
    );
    await expect(select()).rejects.toThrow("REPLICA_ROLLUP_INVALID");
    cloud.values.delete(alias);
    const archive = await select();
    expect(archive.rollup.id).toBe(original.id);
    joined = await importReplicaRollup({
      driver: target,
      configuration: { ...scope, actor: "next" },
      policies,
      options: latest,
      schemaRevision: 1,
      rollup: archive.rollup,
    });
    expect(joined.protocolEpoch).toBe(3);
    expect(joined.rollupReceipt()).toBeUndefined();
    expect(target.db.prepare("SELECT count(*) FROM entries WHERE title=?").pluck().get(large)).toBe(
      1n
    );
    const restoredStore = joined;
    const maintenance = new ReplicaRollupMaintenance(
      restoredStore,
      cloud,
      1,
      policies,
      latest,
      check => openDesktopReplicaRollupSnapshot(restoredStore, policies, latest, check),
      { events: 5000, bytes: 32 * 1024 * 1024, intervalMs: 0 }
    );
    freshSync = new AutomaticReplicaSync(
      joined,
      cloud,
      1,
      600000,
      undefined,
      undefined,
      undefined,
      context => maintenance.run(context)
    );
    await freshSync.start();
    await freshSync.stop();
    expect(cloud.puts.filter(n => n.includes("/events/"))).toEqual([]);
    const successor = joined.rollupReceipt();
    expect(successor && JSON.parse(successor.manifest).protocolEpoch).toBe(3);
    const selected = await select();
    expect(selected.rollup.id).toBe(successor?.id);
    latestJoin = await importReplicaRollup({
      driver: recovered,
      configuration: { ...scope, actor: "last" },
      policies,
      options: latest,
      schemaRevision: 1,
      rollup: selected.rollup,
    });
    expect(
      recovered.db.prepare("SELECT count(*) FROM entries WHERE title=?").pluck().get(large)
    ).toBe(1n);
    expect(cloud.puts.filter(n => n.includes("/epoch-2/"))).toEqual([]);
    joined.write(db => db.exec("INSERT INTO entries(title)VALUES('v3-only')"));
    await freshSync.start();
    await freshSync.stop();
    const laterV3 = await publishReplicaRollup(cloud, await prepareReplicaRollupSource(joined, 1));
    await receiveReplicaRollup(joined, laterV3, 1);
    for (const name of cloud.values.keys())
      if (name.includes("/events/")) cloud.values.delete(name);
    oldStore.write(db => db.exec("INSERT INTO entries(title)VALUES('v2-only')"));
    const fork = objects(),
      offline = new AutomaticReplicaSync(oldStore, fork, 1, 600000);
    try {
      await offline.start();
    } finally {
      await offline.stop();
    }
    const laterV2 = await publishReplicaRollup(fork, await prepareReplicaRollupSource(oldStore, 1));
    expect(laterV2.manifest.covered).toEqual({ retained: "2" });
    expect(laterV3.manifest.covered).toEqual({ retained: "1", next: "1" });
    for (const [name, bytes] of fork.values)
      if (name.includes("/rollups/")) cloud.values.set(name, bytes);
    await expect(select()).rejects.toThrow("REPLICA_ROLLUP_WAITING");
    await freshSync.start();
    await freshSync.stop();
    const merged = await select();
    expect(merged.rollup.manifest.protocolEpoch).toBe(3);
    expect(merged.rollup.manifest.covered).toEqual({ retained: "2", next: "1" });
    expect(
      target.db
        .prepare("SELECT title FROM entries WHERE title IN ('v2-only','v3-only') ORDER BY title")
        .pluck()
        .all()
    ).toEqual(["v2-only", "v3-only"]);
  } finally {
    await oldSync.stop();
    await freshSync?.stop();
    oldStore.close();
    if (joined) joined.close();
    else target.close();
    if (latestJoin) latestJoin.close();
    else recovered.close();
  }
}, 120000);

it("旧大字段被覆盖后，裁剪仍须重验它的远端分片；修复后只删除原事件和基线页", async () => {
  const storage = objects(),
    attempts: string[][] = [];
  let failDelete = true;
  const provider = {
    ...storage,
    async deleteObjects(names: readonly string[]) {
      attempts.push([...names]);
      if (failDelete) {
        failDelete = false;
        throw Error("interrupted before delete");
      }
      for (const name of names) storage.values.delete(name);
      return { deleted: names };
    },
  };
  const d = new ReplicaDriver();
  d.db.exec(
    "CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT);INSERT INTO entries(title)VALUES('seed')"
  );
  const scope = { source: "field-prune", epoch: "epoch", actor: "a" },
    options = { protocolEpoch: 3, compatibleReadEpochs: [1, 2] },
    policies = { entries: {} };
  const a = await ReplicaStore.open(d, scope, policies, undefined, undefined, {}, options);
  const sync = new AutomaticReplicaSync(a, provider, 1, 600000);
  try {
    a.write(db => db.prepare("UPDATE entries SET title=?").run("X".repeat(1024 * 1024 + 12)));
    a.write(db => db.exec("UPDATE entries SET title='short'"));
    await sync.start();
    await sync.stop();
    const rollup = await publishReplicaRollup(provider, await prepareReplicaRollupSource(a, 1));
    await receiveReplicaRollup(a, rollup, 1);
    await sync.start();
    await sync.stop();
    expect(rollup.manifest.fieldRoots?.length).toBe(1);
    const maintenance = new ReplicaRollupMaintenance(
      a,
      provider,
      1,
      policies,
      options,
      check => openDesktopReplicaRollupSnapshot(a, policies, options, check),
      { events: 5000, bytes: 32 * 1024 * 1024, intervalMs: 0 }
    );
    const context = {
      generation: 1,
      dataRoot: sync.dataRoot,
      eventRoots: [sync.eventsRoot],
      check: () => {},
      peers: async () => a.peerView(),
    };
    await maintenance.run(context);
    expect(attempts.length).toBeGreaterThan(0);
    const before = attempts.length;
    const [missing, original] = [...storage.values].find(([name]) =>
      name.includes("/fields/chunks/")
    )!;
    storage.values.delete(missing);
    await maintenance.run(context);
    expect(attempts.length).toBe(before);
    storage.values.set(missing, original);
    await maintenance.run(context);
    expect(attempts.length).toBeGreaterThan(before);
    expect(attempts.flat().some(name => name.includes("/fields/"))).toBe(false);
  } finally {
    await sync.stop();
    a.close();
  }
});

it("同一字段根被重复引用超出行预算时，加入端只读根清单并拒绝下载分片", async () => {
  const mb = 1024 * 1024,
    encode = (v: unknown) => new TextEncoder().encode(canonicalJson(v));
  const manifest = encode([
    "tau.field@1",
    "canonical-field-json@1",
    String(64 * mb),
    "1".repeat(64),
    [["64", "2".repeat(64)]],
  ]);
  const hash = bytesHash(manifest),
    root = "fixture/data/epoch-3/fields/roots/" + hash + ".bin";
  const frame = encode({
    ref: { table: "entries" },
    fields: Object.fromEntries(
      ["a", "b", "c", "d", "e"].map(key => [key, { value: { $tauField: hash } }])
    ),
  });
  const reads: string[] = [];
  await expect(
    receiveReplicaCheckpointRow(
      {
        async get(name) {
          reads.push(name);
          return name === root ? manifest : undefined;
        },
      },
      "fixture/",
      frame
    )
  ).rejects.toThrow("REPLICA_FIELD_INVALID");
  expect(reads).toEqual([root]);
});

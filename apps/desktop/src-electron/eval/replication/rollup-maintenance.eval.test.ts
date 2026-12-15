import { ReplicaProviderSession } from "@tau/database-replication/provider-session";
import { importReplicaRollup } from "@tau/database-replication/rollup-import";
import { ReplicaRollupMaintenance } from "@tau/database-replication/rollup-maintenance";
import { prepareReplicaRollupSource } from "@tau/database-replication/rollup-state";
import {
  publishReplicaRollup,
  replicaRollupObjectRoot,
  type ReplicaRollupManifest,
} from "@tau/database-replication/rollup-transfer";
import { ReplicaStore } from "@tau/database-replication/store";
import { AutomaticReplicaSync, bytesHash } from "@tau/database-replication/transport";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { canonicalJson, wrapReplicaPublicationFrame } from "@tau/db-schema/replication";
import replicaMetadataSql from "@tau/db-schema/schema/main/54_replication.sql?raw";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { openDesktopReplicaRollupSnapshot } from "../../main/modules/database-replication/rollup-snapshot";

it("桌面自动滚动先验证完整恢复，慢移动端确认后才裁剪；丢删除回执重试不重发原件且保留新封套", async () => {
  const left = new ReplicaDriver(),
    runtime = await WasmReplicaRuntime.create(),
    right = runtime.open();
  // 正式库的持久触发器依赖视图，缺失时恢复副本连 INSERT 都无法准备。
  const sql = `CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT);
    CREATE VIEW entry_titles AS SELECT title FROM entries;
    CREATE TRIGGER distinct_title BEFORE INSERT ON entries
    WHEN EXISTS(SELECT 1 FROM entry_titles WHERE title=NEW.title)
    BEGIN SELECT RAISE(ABORT,'duplicate title'); END`;
  left.db.exec(sql);
  right.db.exec(sql);
  left.db.exec("INSERT INTO entries(title)VALUES('原基线')");
  const configuration = { source: "automatic-rollup", epoch: "epoch", actor: "desktop" },
    policies = { entries: { triggerRoles: { distinct_title: "guard" as const } } },
    options = { protocolEpoch: 1, compatibleReadEpochs: [], metadataStorage: 2 as const };
  const a = await ReplicaStore.open(
      left,
      configuration,
      policies,
      undefined,
      undefined,
      {},
      options
    ),
    b = await ReplicaStore.open(
      right,
      { ...configuration, actor: "phone" },
      policies,
      a.checkpoint(),
      undefined,
      {},
      options
    );
  const objects = new Map<string, Uint8Array>(),
    puts: string[] = [],
    deleted: string[] = [],
    snapshots: string[] = [];
  let corrupt = true,
    loseDelete = true;
  let brokenPart: string | undefined;
  const reads = new Map<string, number>();
  const provider = {
    async get(name: string) {
      const value = objects.get(name);
      const count = (reads.get(name) ?? 0) + 1;
      reads.set(name, count);
      if (corrupt && name.includes("/rollups/parts/") && count > 2) return value?.slice(1);
      if (name === brokenPart) return value?.slice(1);
      return value?.slice();
    },
    async putImmutable(name: string, bytes: Uint8Array) {
      const saved = objects.get(name);
      if (saved && bytesHash(saved) !== bytesHash(bytes)) throw new Error("immutable conflict");
      objects.set(name, bytes.slice());
      puts.push(name);
    },
    async list(prefix: string, after?: string) {
      const names = [...objects.keys()]
        .filter(name => name.startsWith(prefix) && (!after || name > after))
        .sort();
      const page = names.slice(0, 2);
      return { names: page, next: names.length > 2 ? page.at(-1) : undefined };
    },
    async deleteObjects(names: readonly string[]) {
      for (const name of names) {
        objects.delete(name);
        deleted.push(name);
      }
      if (loseDelete) {
        loseDelete = false;
        throw new Error("lost delete acknowledgement");
      }
      return { deleted: names };
    },
  };
  const snapshot = async (check: () => void) => {
    const result = await openDesktopReplicaRollupSnapshot(a, policies, options, check);
    snapshots.push(result.store.driver.db.name);
    return result;
  };
  const maintenance = new ReplicaRollupMaintenance(a, provider, 1, policies, options, snapshot, {
    events: 1,
    bytes: 1024 * 1024,
    intervalMs: 0,
  });
  const syncA = new AutomaticReplicaSync(
      a,
      provider,
      1,
      600000,
      undefined,
      undefined,
      undefined,
      context => maintenance.run(context)
    ),
    syncB = new AutomaticReplicaSync(b, provider, 1, 600000);
  try {
    await syncB.start();
    await syncB.stop();
    await syncA.start();
    await syncA.stop();
    expect(snapshots).toEqual([]);
    b.write(db => db.exec("INSERT INTO entries(title)VALUES('离线移动输入')"));
    a.write(db => db.exec("INSERT INTO entries(title)VALUES('桌面输入')"));
    const raw = a.frames()[0];
    if (!raw) throw new Error("缺少实际原包");
    await syncA.start();
    await syncA.stop();
    expect(deleted).toEqual([]);
    expect(a.rollupReceipt()).toBeUndefined();
    expect([...objects.keys()].filter(name => name.includes("/rollups/manifests/"))).toEqual([]);
    expect(snapshots.every(file => !existsSync(file))).toBe(true);
    corrupt = false;
    await syncA.start();
    await syncA.stop();
    const receipt = a.rollupReceipt();
    if (!receipt) throw new Error("完整恢复核验后没有接纳回执");
    expect(
      objects.get(
        [...objects.keys()].find(name => name.endsWith(`/manifests/${receipt.id}.json`)) ?? ""
      )
    ).toEqual(Buffer.from(receipt.manifest));
    expect(deleted).toEqual([]);
    await syncB.start();
    await syncB.stop();
    await syncA.start();
    await syncA.stop();
    expect(deleted).toEqual([]);
    const variant = wrapReplicaPublicationFrame(
      raw,
      canonicalJson({ id: "late-group", events: ["desktop#1"] })
    );
    expect(await b.receive(variant)).toBe("known");
    b.reconcile();
    await syncB.start();
    await syncB.stop();
    await syncA.start();
    await syncA.stop();
    expect(deleted.some(name => name.includes("/events/"))).toBe(true);
    const afterLoss = deleted.length;
    puts.length = 0;
    const current = JSON.parse(
        a.rollupReceipt()?.manifest ?? "null"
      ) as ReplicaRollupManifest | null,
      currentPart = current?.parts.find(part => part.kind === "current");
    if (!current || !currentPart) throw new Error("缺少实际当前状态页");
    brokenPart = `${replicaRollupObjectRoot(current)}parts/${currentPart.hash}.bin`;
    await syncA.start();
    await syncA.stop();
    expect(deleted.length).toBe(afterLoss);
    brokenPart = undefined;
    await syncA.start();
    await syncA.stop();
    expect(deleted.length).toBeGreaterThan(afterLoss);
    expect(puts).toEqual([]);
    const beforeCold = snapshots.length,
      reopenedMaintenance = new ReplicaRollupMaintenance(
        a,
        provider,
        1,
        policies,
        options,
        snapshot,
        { events: 1, bytes: 1024 * 1024, intervalMs: 0 }
      ),
      cold = new AutomaticReplicaSync(
        a,
        provider,
        1,
        600000,
        undefined,
        undefined,
        undefined,
        context => reopenedMaintenance.run(context)
      );
    try {
      await cold.start();
    } finally {
      await cold.stop();
    }
    expect(snapshots.length).toBe(beforeCold);
    expect(cold.diagnostics.snapshot().recent.some(event => event.payloadKind === "rollup")).toBe(
      false
    );
    // 旧副本可能只有已应用回执。重建缺失索引前，不能将已归档事件重新上传。
    left.db.exec("DELETE FROM replica_rollup_frames");
    await syncA.start();
    await syncA.stop();
    expect(a.archivedEncodings({ id: a.rollupReceipt()!.id, hashes: [bytesHash(raw)] })).toContain(
      bytesHash(raw)
    );
    expect(puts).toEqual([]);
    const variantName = `${syncA.eventsRoot}${bytesHash(variant)}.bin`;
    expect(objects.get(variantName)).toEqual(variant);
    expect(deleted).not.toContain(variantName);
    expect(objects.has(`${syncA.dataRoot}checkpoint.json`)).toBe(true);
    expect([...objects.keys()].filter(name => name.includes("/checkpoint-parts/"))).toEqual([]);
    expect(
      deleted.every(name => name.includes("/events/") || name.includes("/checkpoint-parts/"))
    ).toBe(true);
    expect(a.driver.db).toBe(left.db);
    expect(snapshots.every(file => !existsSync(file))).toBe(true);
    expect(left.db.prepare("SELECT title FROM entries ORDER BY title").all()).toEqual([
      { title: "原基线" },
      { title: "桌面输入" },
      { title: "离线移动输入" },
    ]);
    expect(right.db.prepare("SELECT title FROM entries ORDER BY title").all()).toEqual(
      left.db.prepare("SELECT title FROM entries ORDER BY title").all()
    );
    const root = resolve(
      process.cwd(),
      process.env.TAU_REPLICA_EVAL_ARTIFACTS ?? "../../output/replica-business",
      "rollup-maintenance",
      randomUUID()
    );
    mkdirSync(root, { recursive: true });
    writeFileSync(resolve(root, "desktop.sqlite"), left.db.serialize());
    writeFileSync(resolve(root, "wasm-mobile.sqlite"), right.db.serialize());
    const anchor = objects.get(`${syncA.dataRoot}checkpoint.json`);
    if (!anchor) throw new Error("原检查点身份锚点缺失");
    writeFileSync(resolve(root, "anchor.json"), anchor);
    writeFileSync(
      resolve(root, "result.json"),
      JSON.stringify(
        { deleted, snapshots, remaining: [...objects.keys()], receipt: a.rollupReceipt() },
        null,
        2
      )
    );
    for (const [name, bytes] of objects)
      if (name.includes("/rollups/manifests/"))
        writeFileSync(resolve(root, `${bytesHash(bytes)}.json`), bytes);
    console.info(`[rollup-maintenance] ${root}`);
  } finally {
    await syncA.stop();
    await syncB.stop();
    a.close();
    b.close();
  }
});

it("提供方真正重绑到空存储后从保留原件重建滚动材料，原队列和原检查点不变", async () => {
  const driver = new ReplicaDriver();
  driver.db.exec(
    // 跨页建立的基线保留各页接纳顺序，不能在滚动恢复时按引用全局重排。
    `CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT);
     WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<256)
     INSERT INTO entries(title) SELECT '原基线'||i FROM ids`
  );
  const policies = { entries: {} },
    options = { protocolEpoch: 1, compatibleReadEpochs: [] },
    store = await ReplicaStore.open(
      driver,
      { source: "rollup-provider-rebind", epoch: "epoch", actor: "desktop" },
      policies,
      undefined,
      undefined,
      {},
      options
    );
  const pools = [new Map<string, Uint8Array>(), new Map<string, Uint8Array>()];
  let generation = 0,
    denied = 0;
  const provider = new ReplicaProviderSession(async () => {
    const current = generation,
      pool = pools[current];
    if (!pool) throw new Error("缺少隔离提供方");
    return {
      isCurrent: () => current === generation,
      async get(name: string) {
        return pool.get(name)?.slice();
      },
      async putImmutable(name: string, bytes: Uint8Array) {
        const saved = pool.get(name);
        if (saved && bytesHash(saved) !== bytesHash(bytes)) throw new Error("immutable conflict");
        pool.set(name, bytes.slice());
      },
      async list(prefix: string) {
        return { names: [...pool.keys()].filter(name => name.startsWith(prefix)).sort() };
      },
      async deleteObjects(names: readonly string[]) {
        if (current === 0) {
          denied++;
          throw new Error("REPLICA_DELETE_FORBIDDEN");
        }
        for (const name of names) pool.delete(name);
        return { deleted: names };
      },
    };
  });
  const maintenance = new ReplicaRollupMaintenance(
      store,
      provider,
      1,
      policies,
      options,
      check => openDesktopReplicaRollupSnapshot(store, policies, options, check),
      { events: 1, bytes: 1024 * 1024, intervalMs: 0 }
    ),
    sync = new AutomaticReplicaSync(
      store,
      provider,
      1,
      600000,
      undefined,
      undefined,
      undefined,
      context => maintenance.run(context)
    );
  const originals = () => ({
    events: driver.db
      .prepare("SELECT id,hex(payload) AS payload FROM replica_events ORDER BY id")
      .all(),
    outbox: driver.db.prepare("SELECT event_id FROM replica_outbox").all(),
    checkpoint: driver.db.prepare("SELECT hex(checkpoint) AS payload FROM replica_state").get(),
  });
  try {
    store.write(db => db.exec("INSERT INTO entries(title)VALUES('未确认原件')"));
    await sync.start();
    await sync.flush();
    await sync.flush();
    expect(sync.status).toMatchObject({ phase: "idle", deleteForbidden: true });
    const uploaded = sync.diagnostics
      .snapshot()
      .recent.filter(event => event.payloadKind === "rollup")
      .reduce((sum, event) => sum + (event.uploadBytes ?? 0), 0);
    const remoteBytes = [...pools[0]!.entries()]
      .filter(([name]) => name.includes("/rollups/"))
      .reduce((sum, [, bytes]) => sum + bytes.byteLength, 0);
    expect(remoteBytes).toBeGreaterThan(0);
    expect(uploaded).toBe(remoteBytes);
    expect(denied).toBe(1);
    await sync.stop();
    const before = originals();
    if (!store.rollupReceipt()) throw new Error("原提供方缺少滚动接纳");
    generation = 1;
    await sync.start();
    await sync.flush();
    await sync.stop();
    const receipt = store.rollupReceipt();
    if (!receipt) throw new Error("新提供方缺少滚动接纳");
    const remote = pools[1];
    if (!remote) throw new Error("新提供方不可读取");
    expect(
      remote.get(
        `${replicaRollupObjectRoot({ source: store.configuration.source, epoch: store.configuration.epoch, protocolEpoch: 1 })}manifests/${receipt.id}.json`
      )
    ).toEqual(Buffer.from(receipt.manifest));
    expect(originals()).toEqual(before);
    expect(driver.db.prepare("SELECT title FROM entries ORDER BY id").all()).toEqual([
      ...Array.from({ length: 256 }, (_, i) => ({ title: `原基线${i + 1}` })),
      { title: "未确认原件" },
    ]);
  } finally {
    await sync.stop();
    await provider.close();
    store.close();
  }
});

it("字节摘要正确但当前值违背原事件的滚动材料不能封口，隔离接纳回滚并保留原库与本机行", async () => {
  const source = new ReplicaDriver(),
    target = new ReplicaDriver();
  const sql =
    "CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT);CREATE TABLE local_sentinel(value TEXT);INSERT INTO local_sentinel VALUES('本机原件')";
  source.db.exec(sql);
  target.db.exec(sql);
  target.db.exec(replicaMetadataSql);
  source.db.exec("INSERT INTO entries(title)VALUES('原基线')");
  const configuration = { source: "rollup-replay-check", epoch: "epoch", actor: "writer" },
    policies = { entries: {}, local_sentinel: { scope: "local" as const } },
    options = { protocolEpoch: 1, compatibleReadEpochs: [] };
  const writer = await ReplicaStore.open(
    source,
    configuration,
    policies,
    undefined,
    undefined,
    {},
    options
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
  const sync = new AutomaticReplicaSync(writer, provider, 1, 600000);
  let restored: ReplicaStore | undefined;
  try {
    writer.write(db => db.exec("UPDATE entries SET title='合法修改'"));
    await sync.start();
    await sync.stop();
    const prepared = await prepareReplicaRollupSource(writer, 1),
      before = source.db.prepare("SELECT hex(payload) AS payload FROM replica_events").all(),
      field = writer.profile.tables
        .find(table => table.name === "entries")
        ?.fields.find(field => field.columns.includes("title"));
    if (!field) throw new Error("缺少标题声明");
    const corrupted = {
      ...prepared,
      async *pages(kind: Parameters<typeof prepared.pages>[0]) {
        for await (const page of prepared.pages(kind))
          yield kind !== "current"
            ? page
            : page.map(bytes => {
                const row = JSON.parse(new TextDecoder().decode(bytes));
                row.fields[field.id].value = {
                  kind: "values",
                  values: [{ kind: "text", value: "违背原事件的当前值" }],
                };
                return new TextEncoder().encode(canonicalJson(row));
              });
      },
    };
    const accept = async (rollup: Parameters<typeof importReplicaRollup>[0]["rollup"]) => {
      restored = await importReplicaRollup({
        driver: target,
        configuration: { ...configuration, actor: "joined" },
        policies,
        options,
        schemaRevision: 1,
        rollup,
      });
    };
    await expect(publishReplicaRollup(provider, corrupted, accept)).rejects.toThrow(
      "当前状态与原基线完整重放不符"
    );
    expect([...objects.keys()].filter(name => name.includes("/rollups/manifests/"))).toEqual([]);
    expect(target.db.prepare("SELECT count(*) AS n FROM replica_state").get()).toEqual({ n: 0n });
    expect(target.db.prepare("SELECT count(*) AS n FROM entries").get()).toEqual({ n: 0n });
    expect(target.db.prepare("SELECT value FROM local_sentinel").all()).toEqual([
      { value: "本机原件" },
    ]);
    expect(source.db.prepare("SELECT hex(payload) AS payload FROM replica_events").all()).toEqual(
      before
    );
    expect(source.db.prepare("SELECT event_id FROM replica_outbox").all()).toEqual([
      { event_id: "writer#1" },
    ]);
    await publishReplicaRollup(provider, await prepareReplicaRollupSource(writer, 1), accept);
    expect(target.db.prepare("SELECT title FROM entries").all()).toEqual([{ title: "合法修改" }]);
    const root = resolve(
      process.cwd(),
      process.env.TAU_REPLICA_EVAL_ARTIFACTS ?? "../../output/replica-business",
      "rollup-maintenance-replay",
      randomUUID()
    );
    mkdirSync(root, { recursive: true });
    writeFileSync(resolve(root, "source.sqlite"), source.db.serialize());
    writeFileSync(resolve(root, "restored.sqlite"), target.db.serialize());
    console.info(`[rollup-maintenance-replay] ${root}`);
  } finally {
    await sync.stop();
    writer.close();
    if (restored) restored.close();
    else if (target.db.open) target.close();
  }
});

it("文件滚动快照遇并发提交时保全原连接和新输入，释放所属副本后可重试", async () => {
  const driver = new ReplicaDriver();
  driver.db.exec("CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT)");
  const policies = { entries: {} },
    options = { protocolEpoch: 1, compatibleReadEpochs: [] };
  const store = await ReplicaStore.open(
    driver,
    { source: "snapshot-race", epoch: "epoch", actor: "desktop" },
    policies,
    undefined,
    undefined,
    {},
    options
  );
  const files: string[] = [],
    backup = driver.db.backup.bind(driver.db);
  const intercepted = vi.spyOn(driver.db, "backup").mockImplementation(async (file, settings) => {
    files.push(file);
    const result = await backup(file, settings);
    store.write(db => db.exec("INSERT INTO entries(title)VALUES('并发新输入')"));
    return result;
  });
  try {
    await expect(
      openDesktopReplicaRollupSnapshot(store, policies, options, () => undefined)
    ).rejects.toThrow("REPLICA_ROLLUP_SOURCE_CHANGED");
    expect(files.every(file => !existsSync(file))).toBe(true);
    expect(driver.db.prepare("SELECT title FROM entries").all()).toEqual([{ title: "并发新输入" }]);
    expect(driver.db.prepare("SELECT event_id FROM replica_outbox").all()).toEqual([
      { event_id: "desktop#1" },
    ]);
    intercepted.mockRestore();
    const snapshot = await openDesktopReplicaRollupSnapshot(
        store,
        policies,
        options,
        () => undefined
      ),
      file = snapshot.store.driver.db.name;
    expect(snapshot.store.driver.db.prepare("SELECT title FROM entries").all()).toEqual([
      { title: "并发新输入" },
    ]);
    await snapshot.close();
    expect(existsSync(file)).toBe(false);
  } finally {
    intercepted.mockRestore();
    store.close();
  }
});

it("后台整理退出后从失败时刻退避，普通事件照常发送，之后能重建并接纳快照", async () => {
  const driver = new ReplicaDriver();
  driver.db.exec("CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT)");
  const policies = { entries: {} },
    options = { protocolEpoch: 1, compatibleReadEpochs: [] };
  const source = await ReplicaStore.open(
    driver,
    { source: "rollup-retry", epoch: "epoch", actor: "desktop" },
    policies,
    undefined,
    undefined,
    {},
    options
  );
  const files = new Map<string, Uint8Array>();
  const provider = {
    async get(name: string) {
      return files.get(name)?.slice();
    },
    async putImmutable(name: string, bytes: Uint8Array) {
      files.set(name, bytes.slice());
    },
    async list(prefix: string) {
      return { names: [...files.keys()].filter(name => name.startsWith(prefix)).sort() };
    },
  };
  let interrupted = false,
    deferred = false,
    failed = false,
    released = false;
  const maintenance = new ReplicaRollupMaintenance(
    source,
    provider,
    1,
    policies,
    options,
    async check => {
      if (!interrupted) {
        interrupted = true;
        source.write(db => db.exec("INSERT INTO entries(title) VALUES('during-backup')"));
        check();
      }
      if (!failed)
        return {
          async execute(_existing, context) {
            if (!deferred) {
              source.write(db => db.exec("INSERT INTO entries(title) VALUES('during-replay')"));
              if (context.shouldYield?.()) return undefined;
            }
            // 现场完整回放比检查间隔更长，开始时间不能作为下次重试的起点。
            vi.advanceTimersByTime(120_000);
            failed = true;
            throw new Error("REPLICA_ROLLUP_PROCESS_EXIT");
          },
          async close() {
            if (failed) released = true;
            else deferred = true;
          },
        };
      return openDesktopReplicaRollupSnapshot(source, policies, options, check);
    },
    { events: 1, bytes: 1024, intervalMs: 60_000 }
  );
  const sync = new AutomaticReplicaSync(
    source,
    provider,
    1,
    600000,
    undefined,
    undefined,
    undefined,
    context => maintenance.run(context)
  );
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    source.write(db => db.exec("INSERT INTO entries(title) VALUES('first')"));
    await sync.start();
    expect(source.rollupReceipt()).toBeUndefined();
    expect(released).toBe(false);
    for (const frame of source.frames())
      expect(files.get(sync.eventsRoot + bytesHash(frame) + ".bin")).toEqual(Buffer.from(frame));
    // 新输入打断的是备份，下一次例行检查仍要执行，不能算作整理失败而长时间退避。
    vi.advanceTimersByTime(61_000);
    await sync.flush();
    expect(deferred).toBe(true);
    expect(source.rollupReceipt()).toBeUndefined();
    expect([...files.keys()].some(name => name.includes("/manifests/"))).toBe(false);
    for (const frame of source.frames())
      expect(files.get(sync.eventsRoot + bytesHash(frame) + ".bin")).toEqual(Buffer.from(frame));
    vi.advanceTimersByTime(61_000);
    await sync.flush();
    expect(released).toBe(true);
    expect(source.rollupReceipt()).toBeUndefined();
    vi.advanceTimersByTime(61_000);
    source.write(db => db.exec("INSERT INTO entries(title) VALUES('second')"));
    await sync.flush();
    expect(source.rollupReceipt()).toBeUndefined();
    const frames = source.frames();
    expect(frames.length).toBeGreaterThan(0);
    for (const frame of frames)
      expect(files.get(sync.eventsRoot + bytesHash(frame) + ".bin")).toEqual(Buffer.from(frame));
    vi.advanceTimersByTime(3_600_000);
    await sync.flush();
    const receipt = source.rollupReceipt();
    if (!receipt) throw new Error("退避后未生成可恢复快照");
    expect(
      [...files.keys()].some(name => name.endsWith("/manifests/" + receipt.id + ".json"))
    ).toBe(true);
  } finally {
    vi.useRealTimers();
    await sync.stop();
    source.close();
  }
});

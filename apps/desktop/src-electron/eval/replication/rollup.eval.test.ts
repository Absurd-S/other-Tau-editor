// @vitest-environment node
import { expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { ReplicaStore } from "@tau/database-replication/store";
import { AutomaticReplicaSync, bytesHash } from "@tau/database-replication/transport";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { standaloneImage } from "@tau/database-replication/physical";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import replicaMetadataSql from "@tau/db-schema/schema/main/54_replication.sql?raw";
import { canonicalJson } from "@tau/db-schema/replication";
import { upgradeReplicaReferenceStorage } from "@tau/database-replication/metadata-maintenance";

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

async function rollupTransferFixture() {
  const { canonicalJson, sqlValue } = await import("@tau/db-schema/replication");
  const driver = new ReplicaDriver();
  driver.db.exec(sql);
  const store = await ReplicaStore.open(
    driver,
    { source: "rollup-transfer", epoch: "epoch", actor: "writer" },
    policies,
    undefined,
    undefined,
    {},
    epoch2
  );
  store.write(db => db.exec("INSERT INTO entries(title)VALUES('原始输入')"));
  const token = driver.stamp(),
    original = { ...store.checkpoint(), rows: [] };
  const rows = store.logicalRows(),
    profile = await store.schemaMaterial();
  const metadata = ["replica_events", "replica_applications"].flatMap(table => {
    const columns = driver.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
    return (
      driver.db.prepare(`SELECT * FROM ${table}`).all() as Record<
        string,
        null | bigint | number | string | Uint8Array
      >[]
    ).map(row => ({ table, values: columns.map(column => sqlValue(row[column.name] ?? null)) }));
  });
  const sections: Record<
    import("@tau/database-replication/rollup-transfer").ReplicaRollupSection,
    readonly Uint8Array[]
  > = {
    anchor: [
      Uint8Array.from(
        driver.db.prepare("SELECT checkpoint FROM replica_state").pluck().get() as Uint8Array
      ),
    ],
    profiles: [Uint8Array.from(profile)],
    current: rows.map(row => new TextEncoder().encode(canonicalJson(row))),
    origins: rows.map(row =>
      new TextEncoder().encode(canonicalJson({ ref: row.ref, baseline: null }))
    ),
    metadata: metadata.map(row => new TextEncoder().encode(canonicalJson(row))),
    frames: store.frames().map(frame => Uint8Array.from(frame)),
  };
  const source: import("@tau/database-replication/rollup-transfer").ReplicaRollupSource = {
    header: {
      format: "tau-replica-rollup",
      version: 1,
      protocolEpoch: 2,
      source: store.configuration.source,
      epoch: store.configuration.epoch,
      schemaRevision: 1,
      original,
      current: original,
      baselineRowCount: 0,
      currentRowCount: rows.length,
      profiles: [store.profile.hash],
      covered: { writer: "1" },
      clock: "1",
    },
    async *pages(kind) {
      const page = sections[kind];
      if (page.length) yield page;
    },
    check() {
      if (driver.stamp() !== token) throw new Error("REPLICA_ROLLUP_SOURCE_CHANGED");
    },
  };
  const objects = new Map<string, Uint8Array>(),
    puts: string[] = [];
  const provider = {
    async get(name: string) {
      return objects.get(name)?.slice();
    },
    async putImmutable(name: string, bytes: Uint8Array) {
      const saved = objects.get(name);
      if (saved && bytesHash(saved) !== bytesHash(bytes)) throw new Error("immutable conflict");
      puts.push(name);
      objects.set(name, bytes.slice());
    },
    async list(prefix: string) {
      return { names: [...objects.keys()].filter(name => name.startsWith(prefix)) };
    },
  };
  return { driver, store, source, sections, objects, puts, provider, canonicalJson };
}

it("分页滚动材料规范往返保留基线差异及原始输入，重复发布0 PUT且普通事实与队列不变", async () => {
  const { publishReplicaRollup, readReplicaRollup } =
    await import("@tau/database-replication/rollup-transfer");
  const f = await rollupTransferFixture();
  try {
    const before = [
      f.store.logicalRows(),
      f.driver.db.prepare("SELECT * FROM replica_outbox").all(),
      f.store.frames(),
    ];
    const rollup = await publishReplicaRollup(f.provider, f.source);
    const loaded = await readReplicaRollup(f.provider, { ...f.source.header, id: rollup.id });
    for (const kind of [
      "anchor",
      "profiles",
      "current",
      "origins",
      "metadata",
      "frames",
    ] as const) {
      const rows: unknown[] = [];
      for await (const page of loaded.pages(kind)) rows.push(...page);
      expect(rows).toEqual(f.sections[kind]);
    }
    f.puts.length = 0;
    expect((await publishReplicaRollup(f.provider, f.source)).id).toBe(rollup.id);
    expect(f.puts).toEqual([]);
    expect([
      f.store.logicalRows(),
      f.driver.db.prepare("SELECT * FROM replica_outbox").all(),
      f.store.frames(),
    ]).toEqual(before);
  } finally {
    f.store.close();
  }
});

it("来源变更不封口滚动清单，坏片和伪造展开长度拒绝接纳并保留原输入", async () => {
  const { publishReplicaRollup, readReplicaRollup } =
    await import("@tau/database-replication/rollup-transfer");
  const f = await rollupTransferFixture();
  try {
    const rollup = await publishReplicaRollup(f.provider, f.source);
    const part = rollup.manifest.parts.find(part => part.kind === "current");
    if (!part) throw new Error("缺少状态页");
    const name = [...f.objects.keys()].find(name => name.endsWith(`${part.hash}.bin`));
    if (!name) throw new Error("状态原字节缺失");
    const bytes = f.objects.get(name);
    if (!bytes) throw new Error("状态原字节缺失");
    const broken = bytes.slice();
    broken[broken.length - 1] ^= 1;
    f.objects.set(name, broken);
    const consume = async (input: typeof rollup) => {
      for await (const page of input.pages("current")) void page;
    };
    await expect(consume(rollup)).rejects.toThrow("REPLICA_ROLLUP_INVALID");
    f.objects.set(name, bytes);
    const forged = {
      ...rollup.manifest,
      parts: rollup.manifest.parts.map(value =>
        value === part ? { ...value, rawBytes: 1 } : value
      ),
    };
    const body = new TextEncoder().encode(f.canonicalJson(forged)),
      id = bytesHash(body);
    const manifestName = [...f.objects.keys()].find(name => name.endsWith(`${rollup.id}.json`));
    if (!manifestName) throw new Error("清单缺失");
    f.objects.set(manifestName.replace(rollup.id, id), body);
    const loaded = await readReplicaRollup(f.provider, { ...f.source.header, id });
    await expect(consume(loaded)).rejects.toThrow("REPLICA_ROLLUP_INVALID");
    f.objects.clear();
    const put = f.provider.putImmutable;
    f.provider.putImmutable = async (name, bytes) => {
      await put(name, bytes);
      f.store.write(db => db.exec("UPDATE entries SET title='写入继续保留'"));
    };
    await expect(publishReplicaRollup(f.provider, f.source)).rejects.toThrow(
      "REPLICA_ROLLUP_SOURCE_CHANGED"
    );
    expect([...f.objects.keys()].filter(name => name.includes("/manifests/"))).toEqual([]);
    expect(f.driver.db.prepare("SELECT title FROM entries").get()).toEqual({
      title: "写入继续保留",
    });
    expect(
      f.driver.db.prepare("SELECT event_id FROM replica_outbox ORDER BY event_id").all()
    ).toEqual([{ event_id: "writer#1" }, { event_id: "writer#2" }]);
  } finally {
    f.store.close();
  }
});

for (const platform of ["node", "wasm"] as const)
  for (const integer of [false, true])
    it(`${platform}滚动接纳保留原始基线，迟到离线删除与完整回放一致；COMMIT失败完整回滚后可重试（整数布局=${integer}）`, async () => {
      const { importReplicaRollup } = await import("@tau/database-replication/rollup-import");
      const { prepareReplicaRollupSource } = await import("@tau/database-replication/rollup-state");
      const { publishReplicaRollup } = await import("@tau/database-replication/rollup-transfer");
      const runtime = platform === "wasm" ? await WasmReplicaRuntime.create() : undefined;
      const drivers = Array.from({ length: 6 }, () =>
        runtime ? runtime.open() : new ReplicaDriver()
      );
      const [writer, offline, replay, candidate, naive, formal] = drivers;
      if (!writer || !offline || !replay || !candidate || !naive || !formal)
        throw new Error("隔离副本缺失");
      const schema = `CREATE TABLE parents(id INTEGER PRIMARY KEY AUTOINCREMENT,bytes BLOB,ratio REAL);
CREATE TABLE children(id INTEGER PRIMARY KEY AUTOINCREMENT,parent INTEGER NOT NULL REFERENCES parents(id),created INTEGER NOT NULL,caption TEXT NOT NULL,bytes BLOB NOT NULL);
CREATE TABLE commit_parent(id INTEGER PRIMARY KEY);
CREATE TABLE commit_child(id INTEGER REFERENCES commit_parent(id) DEFERRABLE INITIALLY DEFERRED)`;
      const rules = {
        parents: {},
        children: {},
        commit_parent: { scope: "local" as const },
        commit_child: { scope: "local" as const },
      };
      for (const driver of drivers) driver.db.exec(schema);
      formal.db.exec(replicaMetadataSql);
      writer.db.exec("INSERT INTO parents VALUES(1,x'00FF80',1.25)");
      candidate.db.exec("INSERT INTO commit_parent VALUES(7)");
      const configuration = { source: `rollup-replay-${platform}`, epoch: "epoch", actor: "right" };
      let a = await ReplicaStore.open(
        writer,
        configuration,
        rules,
        undefined,
        undefined,
        {},
        epoch2
      );
      if (integer) {
        a.close({ keepDatabase: true });
        writer.db.transaction(() => upgradeReplicaReferenceStorage(writer.db)).immediate();
        a = await ReplicaStore.open(writer, configuration, rules, undefined, undefined, {}, epoch2);
        candidate.db.exec(replicaMetadataSql);
        for (const driver of [candidate, formal])
          driver.db.transaction(() => upgradeReplicaReferenceStorage(driver.db)).immediate();
      }
      const originalCandidateSchema = candidate.db
        .prepare("SELECT name,sql FROM sqlite_schema ORDER BY name")
        .all();
      const original = a.checkpoint();
      const b = await ReplicaStore.open(
        offline,
        { ...configuration, actor: "left" },
        rules,
        original,
        undefined,
        {},
        epoch2
      );
      const control = await ReplicaStore.open(
        replay,
        { ...configuration, actor: "audit" },
        rules,
        original,
        undefined,
        {},
        epoch2
      );
      let receiver: ReplicaStore | undefined, currentOnly: ReplicaStore | undefined;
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
      const sync = new AutomaticReplicaSync(a, provider, 1, 600000);
      const sourceOriginals = () => ({
        checkpoint: writer.db.prepare("SELECT hex(checkpoint) AS bytes FROM replica_state").get(),
        events: writer.db
          .prepare("SELECT id,hex(payload) AS bytes FROM replica_events ORDER BY id")
          .all(),
        outbox: writer.db.prepare("SELECT * FROM replica_outbox ORDER BY event_id").all(),
      });
      try {
        a.write(db =>
          db.exec(
            "INSERT INTO children(parent,created,caption,bytes)VALUES(1,9223372036854775806,'中文 NUL → 字节',x'00FFFE80')"
          )
        );
        b.write(db => db.exec("DELETE FROM parents WHERE id=1"));
        await sync.start();
        await sync.stop();
        const before = sourceOriginals();
        const source = await prepareReplicaRollupSource(a, 1);
        const privateAnchor = writer.db
          .prepare("SELECT checkpoint FROM replica_state")
          .pluck()
          .get() as Uint8Array;
        expect(Object.keys(JSON.parse(new TextDecoder().decode(privateAnchor)))).toContain(
          "publicationReceipt"
        );
        for await (const page of source.pages("anchor"))
          for (const bytes of page)
            expect(JSON.parse(new TextDecoder().decode(bytes))).toEqual(source.header.original);
        // 旧滚动材料曾携带本机回执；接收仍须保全原事件，但不能继承来源的本机回执。
        const rollup = await publishReplicaRollup(provider, {
          ...source,
          async *pages(kind) {
            if (kind === "anchor") yield [privateAnchor];
            else yield* source.pages(kind);
          },
        });
        const input = {
          driver: candidate,
          configuration: { ...configuration, actor: "joined" },
          policies: rules,
          options: epoch2,
          schemaRevision: 1,
          rollup,
        };
        const { prepareDriverReplicaJoin } =
          await import("@tau/database-replication/bootstrap-driver");
        const { readReplicaJoinSource } = await import("@tau/database-replication/rollup-join");
        for (const name of objects.keys())
          if (name.includes("/checkpoint-parts/")) objects.delete(name);
        const captured = {
          sourceId: configuration.source,
          generation: "candidate",
          epoch: configuration.epoch,
          actor: "formal",
          profileHash: a.profile.hash,
          tables: ["children", "parents"],
        };
        let rejectFinal = true;
        const joinAccess = {
          check: () => undefined,
          async beforeCommit() {
            if (rejectFinal) {
              rejectFinal = false;
              throw new Error("final installation interrupted");
            }
          },
          async createDriver(image: Uint8Array) {
            return formal.fork(image);
          },
          async checkpoint(profile: import("@tau/db-schema/replication").ReplicationProfile) {
            return readReplicaJoinSource(
              provider,
              {
                sourceId: configuration.source,
                epoch: configuration.epoch,
                profileHash: profile.hash,
                schemaRevision: 1,
              },
              profile,
              1,
              2
            );
          },
        };
        const joinOptions = { configuration: captured, policies: rules, storeOptions: epoch2 };
        await expect(prepareDriverReplicaJoin(formal, joinOptions, joinAccess)).rejects.toThrow(
          "final installation interrupted"
        );
        expect(formal.db.prepare("SELECT * FROM replica_state").all()).toEqual([]);
        expect(formal.db.prepare("SELECT * FROM replica_events").all()).toEqual([]);
        expect(formal.db.prepare("SELECT * FROM children").all()).toEqual([]);
        await prepareDriverReplicaJoin(formal, joinOptions, joinAccess);
        expect(formal.db.prepare("SELECT * FROM children").all()).toEqual(
          writer.db.prepare("SELECT * FROM children").all()
        );
        expect(
          formal.db.prepare("SELECT id,hex(payload) AS bytes FROM replica_events ORDER BY id").all()
        ).toEqual(before.events);
        expect(formal.db.prepare("SELECT manifest_hash FROM replica_rollup_state").get()).toEqual({
          manifest_hash: rollup.id,
        });
        expect(formal.db.prepare("SELECT actor_id FROM replica_state").get()).toEqual({
          actor_id: "formal",
        });
        const capture = formal.db
          .prepare("SELECT configuration,schema_cookie FROM replica_capture_state")
          .get() as { configuration: string; schema_cookie: bigint };
        expect(JSON.parse(capture.configuration)).toEqual(captured);
        expect(capture.schema_cookie).toBe(formal.db.pragma("schema_version", { simple: true }));
        const exec = candidate.db.exec.bind(candidate.db);
        let failCommit = true;
        candidate.db.exec = text => {
          if (failCommit && text === "RELEASE replica_rollup_import") {
            failCommit = false;
            exec("INSERT INTO commit_child VALUES(999)");
          }
          return exec(text);
        };
        await expect(importReplicaRollup(input)).rejects.toThrow(/FOREIGN KEY|787/i);
        candidate.db.exec = exec;
        expect(candidate.db.inTransaction).toBe(false);
        expect(candidate.db.prepare("SELECT * FROM children").all()).toEqual([]);
        expect(candidate.db.prepare("SELECT * FROM commit_child").all()).toEqual([]);
        expect(candidate.db.prepare("SELECT * FROM commit_parent").all()).toEqual([{ id: 7n }]);
        expect(
          candidate.db.prepare("SELECT name,sql FROM sqlite_schema ORDER BY name").all()
        ).toEqual(originalCandidateSchema);
        expect(sourceOriginals()).toEqual(before);
        receiver = await importReplicaRollup(input);
        expect(receiver.checkpoint()).toEqual(original);
        expect(
          Buffer.from(
            candidate.db.prepare("SELECT checkpoint FROM replica_state").pluck().get() as Uint8Array
          )
        ).toEqual(Buffer.from(canonicalJson(source.header.original)));
        const beforeOriginalReads = candidate.db.serialize();
        for (const row of original.rows)
          for (const [field, value] of Object.entries(row.fields))
            expect(
              receiver.fieldOriginal({
                source: configuration.source,
                epoch: configuration.epoch,
                row: row.ref,
                field,
                origin: { kind: "baseline", checkpoint: original.id },
                sha256: bytesHash(new TextEncoder().encode(canonicalJson(value.value))),
              })
            ).toEqual({ originalProfile: original.profile, field: value });
        expect(candidate.db.serialize()).toEqual(beforeOriginalReads);
        expect(
          candidate.db
            .prepare(
              "SELECT created,typeof(created) AS storage,caption,hex(bytes) AS bytes FROM children"
            )
            .all()
        ).toEqual([
          {
            created: 9223372036854775806n,
            storage: "integer",
            caption: "中文 NUL → 字节",
            bytes: "00FFFE80",
          },
        ]);
        expect(
          candidate.db
            .prepare(
              "SELECT bytes,typeof(bytes) AS storage,ratio,typeof(ratio) AS numeric_storage FROM parents"
            )
            .all()
        ).toEqual(
          writer.db
            .prepare(
              "SELECT bytes,typeof(bytes) AS storage,ratio,typeof(ratio) AS numeric_storage FROM parents"
            )
            .all()
        );
        expect(
          candidate.db
            .prepare("SELECT id,hex(payload) AS bytes FROM replica_events ORDER BY id")
            .all()
        ).toEqual(before.events);
        expect(candidate.db.prepare("SELECT * FROM replica_outbox").all()).toEqual([]);
        await expect(importReplicaRollup(input)).rejects.toThrow("REPLICA_ROLLUP_TARGET_NOT_EMPTY");
        const [late] = b.frames();
        if (!late) throw new Error("离线原件缺失");
        currentOnly = await ReplicaStore.open(
          naive,
          { ...configuration, actor: "naive" },
          rules,
          { ...original, rows: a.logicalRows() },
          undefined,
          {},
          epoch2
        );
        await currentOnly.receive(late);
        currentOnly.reconcile();
        // 单独把当前状态改成基线，会把原先应成功的较早删除变成冲突。
        expect(naive.db.prepare("SELECT id FROM children").all()).toEqual([{ id: 1n }]);
        for (const frame of a.frames()) await control.receive(frame);
        await control.receive(late);
        control.reconcile();
        receiver.close({ keepDatabase: true });
        receiver = await ReplicaStore.open(
          candidate,
          input.configuration,
          rules,
          undefined,
          undefined,
          {},
          { ...epoch2, initialization: "resume" }
        );
        await receiver.receive(late);
        receiver.reconcile();
        expect(replay.db.prepare("SELECT * FROM parents").all()).toEqual([]);
        expect(replay.db.prepare("SELECT * FROM children").all()).toEqual([]);
        expect(candidate.db.prepare("SELECT * FROM parents").all()).toEqual([]);
        expect(candidate.db.prepare("SELECT * FROM children").all()).toEqual([]);
        expect(receiver.logicalRows()).toEqual(control.logicalRows());
        expect(receiver.outcomes()).toEqual(control.outcomes());
        expect(receiver.outcomes().map(item => [item.event, item.status])).toEqual([
          ["left#1", "applied"],
          ["right#1", "conflict"],
        ]);
        expect(candidate.db.pragma("foreign_key_check")).toEqual([]);
        expect(candidate.db.pragma("integrity_check", { simple: true })).toBe("ok");
        expect(sourceOriginals()).toEqual(before);
        const directory = resolve("../../output/replica-business/rollup-import", randomUUID());
        mkdirSync(directory, { recursive: true });
        for (const [name, driver] of [
          ["source", writer],
          ["offline", offline],
          ["replay", replay],
          ["joined", candidate],
          ["current-only", naive],
          ["formal", formal],
        ] as const)
          writeFileSync(resolve(directory, `${name}.db`), standaloneImage(driver.db.serialize()));
        writeFileSync(
          resolve(directory, "manifest.json"),
          JSON.stringify(rollup.manifest, null, 2)
        );
        console.log(`[stage5-rollup-import] ${directory}`);
      } finally {
        await sync.stop();
        for (const store of [a, b, control, receiver, currentOnly])
          store?.close({ keepDatabase: true });
        for (const driver of drivers) driver.close();
      }
    });

it("滚动接纳沿公开历史规则恢复旧基线与原编码，新字段保真且不会把当前快照冒充原规则", async () => {
  const { importReplicaRollup } = await import("@tau/database-replication/rollup-import");
  const { prepareReplicaRollupSource } = await import("@tau/database-replication/rollup-state");
  const { publishReplicaRollup } = await import("@tau/database-replication/rollup-transfer");
  const driver = new ReplicaDriver(),
    target = new ReplicaDriver();
  driver.db.exec(sql);
  target.db.exec(`${sql};ALTER TABLE entries ADD COLUMN extra BLOB`);
  driver.db.exec("INSERT INTO entries(title)VALUES('原基线')");
  const configuration = { source: "rollup-history", epoch: "epoch", actor: "writer" };
  let store = await ReplicaStore.open(
    driver,
    configuration,
    policies,
    undefined,
    undefined,
    {},
    epoch2
  );
  const previous = store.profile,
    checkpoint = store.checkpoint();
  store.write(db => db.exec("UPDATE entries SET title='旧字段修改'"));
  store.close({ keepDatabase: true });
  driver.db.exec("ALTER TABLE entries ADD COLUMN extra BLOB");
  store = await ReplicaStore.open(
    driver,
    configuration,
    policies,
    undefined,
    undefined,
    {},
    { ...epoch2, previousProfiles: [previous], initialization: "resume" }
  );
  store.write(db => db.exec("UPDATE entries SET extra=x'00FF80'"));
  const { provider } = await rollupTransferFixture().then(f => {
    f.store.close();
    return f;
  });
  const sync = new AutomaticReplicaSync(store, provider, 2, 600000, undefined, {
    schemaRevision: 1,
    profile: previous.hash,
  });
  const originalHeader = driver.db
    .prepare("SELECT hex(checkpoint) AS bytes FROM replica_state")
    .get();
  let receiver: ReplicaStore | undefined;
  try {
    await sync.start();
    await sync.stop();
    const rollup = await publishReplicaRollup(provider, await prepareReplicaRollupSource(store, 2));
    const oldHeader = driver.db.prepare("SELECT hex(checkpoint) AS bytes FROM replica_state").get();
    const events = driver.db
      .prepare("SELECT id,hex(payload) AS bytes FROM replica_events ORDER BY id")
      .all();
    let initialized = false;
    receiver = await importReplicaRollup({
      driver: target,
      configuration: { ...configuration, actor: "joined" },
      policies,
      schemaRevision: 2,
      rollup,
      options: {
        ...epoch2,
        resolvePreviousProfiles: async (_db, current, source) => {
          if (source) {
            expect(source.origin).toEqual({ ...checkpoint, rows: [] });
            expect(source.header.profile).toBe(current.hash);
            expect(source.header.profile).not.toBe(previous.hash);
            initialized = true;
          }
          return [previous];
        },
      },
    });
    expect(initialized).toBe(true);
    expect(target.db.prepare("SELECT title,hex(extra) AS extra FROM entries").all()).toEqual([
      { title: "旧字段修改", extra: "00FF80" },
    ]);
    expect(target.db.prepare("SELECT hex(checkpoint) AS bytes FROM replica_state").get()).toEqual(
      originalHeader
    );
    expect(driver.db.prepare("SELECT hex(checkpoint) AS bytes FROM replica_state").get()).toEqual(
      oldHeader
    );
    expect(
      target.db.prepare("SELECT id,hex(payload) AS bytes FROM replica_events ORDER BY id").all()
    ).toEqual(events);
    expect(receiver.logicalRows()).toEqual(store.logicalRows());
    expect(() => receiver?.reconcile()).not.toThrow();
    expect(receiver.logicalRows()).toEqual(store.logicalRows());
    expect(target.db.pragma("foreign_key_check")).toEqual([]);
  } finally {
    await sync.stop();
    store.close();
    receiver?.close({ keepDatabase: true });
    target.close();
  }
});

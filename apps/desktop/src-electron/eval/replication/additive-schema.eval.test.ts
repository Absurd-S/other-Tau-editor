// @vitest-environment node
import {
  compactReplicaImmutableRows,
  completeReplicaMetadataStorage,
  replicaMetadataStorageReady,
} from "@tau/database-replication/metadata-maintenance";
import { standaloneImage } from "@tau/database-replication/physical";
import { ReplicaIdentities } from "@tau/database-replication/reference-storage";
import {
  readReplicaRowWitness,
  retainNativeUpgradeUnknownRows,
} from "@tau/database-replication/row-witness";
import { ReplicaStore } from "@tau/database-replication/store";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import {
  canonicalJson,
  encodeReplicaEvent,
  type ReplicaEvent,
  type TablePolicy,
} from "@tau/db-schema/replication";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";

const base = `CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT NOT NULL DEFAULT '');
CREATE TABLE guard_parent(id INTEGER PRIMARY KEY);CREATE TABLE guard_child(id INTEGER REFERENCES guard_parent(id) DEFERRABLE INITIALLY DEFERRED);
INSERT INTO entries(title)VALUES('original')`;
const addition = `ALTER TABLE entries ADD COLUMN extra BLOB;
CREATE TABLE details(id INTEGER PRIMARY KEY AUTOINCREMENT,owner INTEGER NOT NULL REFERENCES entries(id),payload BLOB NOT NULL)`;
const policies: Record<string, TablePolicy> = {
  entries: {},
  guard_parent: { scope: "local" },
  guard_child: { scope: "local" },
};
const options = { protocolEpoch: 1 };

it.each(["node", "wasm"] as const)(
  "%s多个新增列版本交错后仍能按早期原规则解码，不用最近的定义替代",
  async platform => {
    const runtime = platform === "wasm" ? await WasmReplicaRuntime.create() : undefined;
    const make = async (version: number) => {
      const driver = runtime ? runtime.open() : new ReplicaDriver();
      driver.db.exec(base);
      if (version) driver.db.exec(`ALTER TABLE entries ADD COLUMN extra${version} TEXT`);
      return ReplicaStore.open(
        driver,
        { source: "history", epoch: "epoch", actor: "device-" + version },
        policies,
        undefined,
        undefined,
        {},
        options
      );
    };
    const target = await make(0);
    try {
      const frames = [];
      for (let version = 1; version <= 18; version++) {
        const peer = await make(version);
        try {
          target.acceptSchema({
            protocolEpoch: 1,
            schemaRevision: version + 1,
            profileHash: peer.profile.hash,
            material: await peer.schemaMaterial(),
          });
          peer.write(db => db.exec(`UPDATE entries SET extra${version}='copy'`));
          const event = peer.frames()[0];
          if (!event) throw new Error("缺少旧规则原包");
          frames.push({ event, hash: peer.profile.hash });
        } finally {
          peer.close();
        }
      }
      for (const { event, hash } of frames) {
        expect(target.readStoredFrame(event).event.profile).toBe(hash);
      }
    } finally {
      target.close();
    }
  }
);

it.each(["node", "wasm"] as const)(
  "%s未知列到达既有物理见证时同事务保全完整原件，COMMIT回滚和升级解包均不丢旧版本",
  async platform => {
    const runtime = platform === "wasm" ? await WasmReplicaRuntime.create() : undefined;
    const left = runtime ? runtime.open() : new ReplicaDriver(),
      right = runtime ? runtime.open() : new ReplicaDriver();
    const sql =
      "CREATE TABLE facts(id TEXT PRIMARY KEY NOT NULL,value INTEGER NOT NULL);CREATE TABLE guard_parent(id INTEGER PRIMARY KEY);CREATE TABLE guard_child(id INTEGER REFERENCES guard_parent(id) DEFERRABLE INITIALLY DEFERRED)";
    left.db.exec(sql + ";INSERT INTO facts VALUES('shared',9223372036854775807)");
    right.db.exec(sql);
    const rules: Record<string, TablePolicy> = {
      facts: { identity: "natural", appendOnly: true, rowSnapshot: "immutable-physical@1" },
      guard_parent: { scope: "local" },
      guard_child: { scope: "local" },
    };
    const configuration = { source: `immutable-unknown-${platform}`, epoch: "epoch", actor: "new" };
    let newer = await ReplicaStore.open(
      left,
      configuration,
      rules,
      undefined,
      undefined,
      {},
      options
    );
    const checkpoint = newer.checkpoint(),
      previous = newer.profile;
    let older = await ReplicaStore.open(
      right,
      { ...configuration, actor: "old" },
      rules,
      checkpoint,
      undefined,
      {},
      options
    );
    try {
      const original = right.db
        .prepare(
          "SELECT r.id AS row_key,r.baseline FROM replica_rows r JOIN replica_identity i USING(id) WHERE i.table_name='facts'"
        )
        .get() as { row_key: string; baseline: Uint8Array };
      expect(readReplicaRowWitness(original.baseline)?.bytes).toBeGreaterThan(0);
      newer.close({ keepDatabase: true });
      const addition = "ALTER TABLE facts ADD COLUMN future BLOB DEFAULT X'00FF80'";
      left.db.exec(addition);
      newer = await ReplicaStore.open(
        left,
        configuration,
        rules,
        undefined,
        undefined,
        {},
        { ...options, previousProfiles: [previous], initialization: "resume" }
      );
      const fact = newer.logicalRows().find(row => row.ref.table === "facts")!;
      const frame = encodeReplicaEvent({
        protocol: 1,
        source: configuration.source,
        epoch: configuration.epoch,
        profile: newer.profile.hash,
        actor: "remote",
        id: "remote#1",
        sequence: "1",
        clock: "2",
        dependencies: [],
        mutations: [
          {
            kind: "create",
            row: fact.ref,
            fields: Object.fromEntries(
              Object.entries(fact.fields).map(([id, field]) => [id, field.value])
            ),
          },
        ],
      });
      const material = await newer.schemaMaterial();
      const announcement = {
        protocolEpoch: 1,
        schemaRevision: 2,
        profileHash: newer.profile.hash,
        material,
      };
      older.acceptSchema(announcement);
      const damaged = Uint8Array.from(material);
      damaged[damaged.length - 1] = 0;
      expect(() => older.acceptSchema({ ...announcement, material: damaged })).toThrow(
        "REPLICA_SCHEMA_HISTORY_INVALID"
      );
      older.acceptSchema(announcement);
      right.db.exec(
        "CREATE TRIGGER fail_unknown_witness AFTER INSERT ON replica_unknown_state BEGIN INSERT INTO guard_child VALUES(909);END"
      );
      await expect(older.receive(frame)).rejects.toThrow(/FOREIGN KEY|787/i);
      expect(
        right.db
          .prepare("SELECT baseline FROM replica_rows WHERE id=?")
          .pluck()
          .get(original.row_key)
      ).toEqual(original.baseline);
      expect(right.db.prepare("SELECT * FROM replica_unknown_state").all()).toEqual([]);
      expect(right.db.prepare("SELECT * FROM replica_events").all()).toEqual([]);
      right.db.exec("DROP TRIGGER fail_unknown_witness");
      expect(await older.receive(frame)).toBe("known");
      older.reconcile();
      expect(older.outcomes()).toMatchObject([{ event: "remote#1", status: "applied" }]);
      const retained = right.db
        .prepare("SELECT baseline FROM replica_rows WHERE id=?")
        .pluck()
        .get(original.row_key) as Uint8Array;
      expect(readReplicaRowWitness(retained)).toBeUndefined();
      expect(older.checkpoint()).toEqual(checkpoint);
      const unknown = right.db.prepare("SELECT * FROM replica_unknown_state").all();
      expect(unknown.length).toBeGreaterThan(0);
      right.db
        .prepare("UPDATE replica_rows SET baseline=? WHERE id=?")
        .run(original.baseline, original.row_key);
      right.db.transaction(() => compactReplicaImmutableRows(right.db))();
      expect(
        right.db
          .prepare("SELECT baseline FROM replica_rows WHERE id=?")
          .pluck()
          .get(original.row_key)
      ).toEqual(retained);
      expect(right.db.prepare("SELECT * FROM replica_unknown_state").all()).toEqual(unknown);
      const originalFrames = older.frames();
      right.db.transaction(() => completeReplicaMetadataStorage(right.db))();
      expect(replicaMetadataStorageReady(right.db)).toBe(true);
      expect(
        right.db
          .prepare(
            "SELECT baseline FROM replica_rows WHERE id=(SELECT id FROM replica_identity WHERE row_key=?)"
          )
          .pluck()
          .get(new ReplicaIdentities(right.db).key(fact.ref))
      ).toEqual(retained);
      expect(right.db.prepare("SELECT * FROM replica_unknown_state").all()).toEqual(unknown);
      older.close({ keepDatabase: true });
      older = await ReplicaStore.open(
        right,
        { ...configuration, actor: "old" },
        rules,
        undefined,
        undefined,
        {},
        { ...options, initialization: "resume" }
      );
      expect(older.checkpoint()).toEqual(checkpoint);
      expect(older.frames()).toEqual(originalFrames);
      older.close({ keepDatabase: true });
      right.db.exec(addition);
      const expandForInstall = retainNativeUpgradeUnknownRows(right.db);
      older = await ReplicaStore.open(
        right,
        { ...configuration, actor: "old" },
        rules,
        undefined,
        undefined,
        {},
        { ...options, previousProfiles: [previous], initialization: "resume" }
      );
      right.db.transaction(() => completeReplicaMetadataStorage(right.db))();
      expandForInstall();
      const installed = right.db
        .prepare(
          "SELECT COALESCE(r.materialized,r.baseline) FROM replica_rows r JOIN replica_identity i USING(id) WHERE i.row_key=?"
        )
        .pluck()
        .get(new ReplicaIdentities(right.db).key(fact.ref)) as Buffer;
      expect(installed.length).toBeGreaterThan(0);
      expect(readReplicaRowWitness(installed)).toBeUndefined();
      expect(right.db.prepare("SELECT * FROM replica_unknown_state").all()).toEqual([]);
      expect(right.db.prepare("SELECT value,future FROM facts").get()).toEqual({
        value: 9223372036854775807n,
        future: Buffer.from([0, 255, 128]),
      });
      expect(await newer.receive(frame)).toBe("known");
      newer.reconcile();
      expect(older.logicalRows()).toEqual(newer.logicalRows());
      expect(
        right.db.prepare("SELECT payload FROM replica_events WHERE id='remote#1'").pluck().get()
      ).toEqual(Buffer.from(frame));
      expect(right.db.pragma("foreign_key_check")).toEqual([]);
    } finally {
      older.close();
      newer.close();
    }
  }
);

for (const platform of ["node", "wasm"] as const)
  it(`${platform}跳过中间版本后接纳迟到纯新增规则，COMMIT失败不泄漏解码许可并在冷重开后保全原包`, async () => {
    const runtime = platform === "wasm" ? await WasmReplicaRuntime.create() : undefined;
    const left = runtime ? runtime.open() : new ReplicaDriver(),
      right = runtime ? runtime.open() : new ReplicaDriver();
    left.db.exec(base);
    right.db.exec(base);
    right.db.exec("DELETE FROM entries");
    const configuration = { source: `additive-skip-${platform}`, epoch: "epoch", actor: "middle" },
      compatibility = { protocolEpoch: 1, compatibleReadEpochs: [] };
    let middle = await ReplicaStore.open(
      left,
      configuration,
      policies,
      undefined,
      undefined,
      {},
      compatibility
    );
    const previous = middle.profile,
      checkpoint = middle.checkpoint();
    let latest = await ReplicaStore.open(
      right,
      { ...configuration, actor: "latest" },
      policies,
      checkpoint,
      undefined,
      {},
      compatibility
    );
    middle.close({ keepDatabase: true });
    latest.close({ keepDatabase: true });
    left.db.exec("ALTER TABLE entries ADD COLUMN payload BLOB");
    right.db.exec(
      "ALTER TABLE entries ADD COLUMN payload BLOB;ALTER TABLE entries ADD COLUMN flag TEXT NOT NULL DEFAULT 'new-default';ALTER TABLE entries ADD COLUMN ordinal INTEGER NOT NULL DEFAULT 9223372036854775806"
    );
    const reopen = {
      ...compatibility,
      previousProfiles: [previous],
      initialization: "resume" as const,
    };
    middle = await ReplicaStore.open(
      left,
      configuration,
      policies,
      undefined,
      undefined,
      {},
      reopen
    );
    latest = await ReplicaStore.open(
      right,
      { ...configuration, actor: "latest" },
      policies,
      undefined,
      undefined,
      {},
      reopen
    );
    try {
      middle.write(db =>
        db.exec("INSERT INTO entries(title,payload)VALUES('中间端离线',x'00FF80')")
      );
      latest.write(db => db.exec("INSERT INTO entries(title,payload)VALUES('最新端离线',x'00AA')"));
      const [frame] = middle.frames();
      if (!frame) throw new Error("中间端离线原件缺失");
      const announcement = {
        protocolEpoch: 1,
        schemaRevision: 2,
        profileHash: middle.profile.hash,
        material: await middle.schemaMaterial(),
      };
      const originals = () => ({
        checkpoint: right.db.prepare("SELECT hex(checkpoint) AS bytes FROM replica_state").get(),
        outbox: right.db.prepare("SELECT * FROM replica_outbox ORDER BY event_id").all(),
        events: right.db
          .prepare(
            "SELECT id,hex(payload) AS bytes FROM replica_events WHERE actor='latest' ORDER BY id"
          )
          .all(),
      });
      const before = originals();
      right.db.exec(
        "CREATE TRIGGER fail_intermediate_material AFTER INSERT ON replica_schema_versions BEGIN INSERT INTO guard_child VALUES(909);END"
      );
      expect(() => latest.acceptSchema(announcement)).toThrow(/FOREIGN KEY|787/i);
      expect(right.db.prepare("SELECT * FROM replica_schema_versions").all()).toEqual([]);
      expect(await latest.receive(frame)).toBe("incompatible");
      expect((await latest.retryRejectedInputs()).recovered).toBe(0);
      expect(originals()).toEqual(before);
      right.db.exec("DROP TRIGGER fail_intermediate_material");
      latest.acceptSchema(announcement);
      expect((await latest.retryRejectedInputs()).recovered).toBe(1);
      latest.reconcile();
      const expected = [
        {
          title: "中间端离线",
          payload: "00FF80",
          flag: "new-default",
          ordinal: 9223372036854775806n,
          storage: "integer",
        },
        {
          title: "最新端离线",
          payload: "00AA",
          flag: "new-default",
          ordinal: 9223372036854775806n,
          storage: "integer",
        },
      ];
      const values = () =>
        right.db
          .prepare(
            "SELECT title,hex(payload) AS payload,flag,ordinal,typeof(ordinal) AS storage FROM entries WHERE title<>'original' ORDER BY title"
          )
          .all();
      expect(values()).toEqual(expected);
      expect(latest.peerPosition().settled).toBe(true);
      expect(right.db.prepare("SELECT * FROM replica_unknown_state").all()).toEqual([]);
      expect(originals()).toEqual(before);
      const logical = latest.logicalRows();
      latest.close({ keepDatabase: true });
      latest = await ReplicaStore.open(
        right,
        { ...configuration, actor: "latest" },
        policies,
        undefined,
        undefined,
        {},
        reopen
      );
      expect(await latest.receive(frame)).toBe("known");
      latest.reconcile();
      expect(values()).toEqual(expected);
      expect(latest.logicalRows()).toEqual(logical);
      expect(originals()).toEqual(before);
      expect(right.db.pragma("foreign_key_check")).toEqual([]);
      const directory = resolve("../../output/replica-business/additive-skip", randomUUID());
      mkdirSync(directory, { recursive: true });
      writeFileSync(resolve(directory, "middle.db"), standaloneImage(left.db.serialize()));
      writeFileSync(resolve(directory, "latest.db"), standaloneImage(right.db.serialize()));
      console.log(`[additive-skip] ${directory}`);
    } finally {
      middle.close();
      latest.close();
    }
  });

for (const platform of ["node", "wasm"] as const)
  it(`${platform}混合版本实时双向保全未知列与表，COMMIT失败完整回滚并在升级后无损解包`, async () => {
    const runtime = platform === "wasm" ? await WasmReplicaRuntime.create() : undefined;
    const left = runtime ? runtime.open() : new ReplicaDriver();
    const right = runtime ? runtime.open() : new ReplicaDriver();
    left.db.exec(base);
    right.db.exec(base);
    const configuration = {
      source: `additive-${platform}`,
      epoch: "library-epoch",
      actor: "new-device",
    };
    let newer = await ReplicaStore.open(
      left,
      configuration,
      policies,
      undefined,
      undefined,
      {},
      options
    );
    const previous = newer.profile;
    const checkpoint = newer.checkpoint();
    // 同一基线而非另建同值资料，才能核验原生命期和历史输入。
    right.db.exec("DELETE FROM entries");
    let older = await ReplicaStore.open(
      right,
      { ...configuration, actor: "old-device" },
      policies,
      checkpoint,
      undefined,
      {},
      options
    );
    try {
      newer.close({ keepDatabase: true });
      left.db.exec(addition);
      newer = await ReplicaStore.open(
        left,
        configuration,
        { ...policies, details: {} },
        undefined,
        undefined,
        {},
        { ...options, previousProfiles: [previous], initialization: "resume" }
      );
      older.acceptSchema({
        protocolEpoch: 1,
        schemaRevision: 2,
        profileHash: newer.profile.hash,
        material: await newer.schemaMaterial(),
      });
      newer.write(db => {
        db.exec(
          "UPDATE entries SET title='from-new',extra=x'00FFFE7F' WHERE id=1;INSERT INTO details(owner,payload)VALUES(1,x'FEFF0001')"
        );
      });
      const frames = newer.frames();
      expect(frames).toHaveLength(1);
      const frame = frames[0];
      if (!frame) throw new Error("缺少新增字段的实际事件");
      const beforeFailed = right.db.prepare("SELECT * FROM replica_state").get();
      right.db.exec(
        "CREATE TRIGGER fail_receive AFTER INSERT ON replica_unknown_state BEGIN INSERT INTO guard_child VALUES(404); END"
      );
      await expect(older.receive(frame)).rejects.toThrow(/FOREIGN KEY|787/i);
      expect(right.db.prepare("SELECT * FROM replica_state").get()).toEqual(beforeFailed);
      expect(right.db.prepare("SELECT count(*) AS n FROM replica_events").get()).toEqual({ n: 0n });
      expect(right.db.prepare("SELECT count(*) AS n FROM replica_unknown_state").get()).toEqual({
        n: 0n,
      });
      right.db.exec("DROP TRIGGER fail_receive");
      expect(await older.receive(frame)).toBe("known");
      older.reconcile();
      expect(right.db.prepare("SELECT title FROM entries").get()).toEqual({ title: "from-new" });
      expect(
        right.db.prepare("SELECT name FROM sqlite_schema WHERE name='details'").get()
      ).toBeUndefined();
      let unknownBefore = right.db
        .prepare("SELECT * FROM replica_unknown_state ORDER BY table_name,field_id,event_id")
        .all();
      expect(unknownBefore).toHaveLength(2);
      expect(await older.receive(frame)).toBe("known");
      older.reconcile();
      expect(
        right.db
          .prepare("SELECT * FROM replica_unknown_state ORDER BY table_name,field_id,event_id")
          .all()
      ).toEqual(unknownBefore);
      newer.write(db => db.exec("UPDATE entries SET extra=x'00FFFE80' WHERE id=1"));
      const unknownOnly = newer
        .frames()
        .map(frame => ({
          frame,
          event: JSON.parse(new TextDecoder().decode(frame)) as ReplicaEvent,
        }))
        .find(({ event }) =>
          event.mutations.every(
            mutation =>
              mutation.kind === "update" &&
              Object.keys(mutation.fields).every(field => field === "extra")
          )
        );
      if (!unknownOnly) throw new Error("没有捕获未知字段独占增量");
      expect(await older.receive(unknownOnly.frame)).toBe("known");
      older.reconcile();
      expect(right.db.prepare("SELECT title FROM entries").get()).toEqual({ title: "from-new" });
      expect(older.outcomes().every(outcome => outcome.status === "applied")).toBe(true);
      unknownBefore = right.db
        .prepare("SELECT * FROM replica_unknown_state ORDER BY table_name,field_id,event_id")
        .all();
      expect(unknownBefore).toHaveLength(3);
      older.write(db =>
        db.exec(
          "UPDATE entries SET title='from-old' WHERE title='from-new';INSERT INTO entries(title)VALUES('created-old')"
        )
      );
      const oldFrames = older.frames();
      const ownEvents = oldFrames
        .map(frame => JSON.parse(new TextDecoder().decode(frame)) as ReplicaEvent)
        .filter(event => event.actor === "old-device");
      expect(ownEvents).toHaveLength(1);
      const oldEvent = ownEvents[0];
      if (!oldEvent) throw new Error("没有捕获旧端的实际编辑");
      expect(
        oldEvent.mutations.every(
          mutation => mutation.kind === "delete" || !Object.hasOwn(mutation.fields, "extra")
        )
      ).toBe(true);
      for (const frame of oldFrames) expect(await newer.receive(frame)).toBe("known");
      newer.reconcile();
      expect(
        left.db.prepare("SELECT title,hex(extra) AS extra FROM entries ORDER BY id").all()
      ).toEqual([
        { title: "from-old", extra: "00FFFE80" },
        { title: "created-old", extra: "" },
      ]);
      const originals = () =>
        right.db.prepare("SELECT id,hex(payload) AS payload FROM replica_events ORDER BY id").all();
      const originalEvents = originals();
      const originalOutbox = right.db
        .prepare("SELECT * FROM replica_outbox ORDER BY event_id")
        .all();
      // 冷重开必须从耐久规则见证恢复未知解码，不能依赖上次进程内注册。
      older.close({ keepDatabase: true });
      older = await ReplicaStore.open(
        right,
        { ...configuration, actor: "old-device" },
        policies,
        undefined,
        undefined,
        {},
        { ...options, initialization: "resume" }
      );
      expect(await older.receive(frame)).toBe("known");
      older.reconcile();
      const unknownImage = standaloneImage(right.db.serialize());
      const originalReferenceState = right.db
        .prepare("SELECT * FROM replica_reference_index_state")
        .all();
      older.close({ keepDatabase: true });
      right.db.exec(addition);
      right.db.exec(
        "CREATE TRIGGER fail_unpack AFTER DELETE ON replica_unknown_state BEGIN INSERT INTO guard_child VALUES(405); END"
      );
      await expect(
        ReplicaStore.open(
          right,
          { ...configuration, actor: "old-device" },
          { ...policies, details: {} },
          undefined,
          undefined,
          {},
          { ...options, previousProfiles: [previous], initialization: "resume" }
        )
      ).rejects.toThrow(/FOREIGN KEY|787/i);
      expect(
        right.db
          .prepare("SELECT * FROM replica_unknown_state ORDER BY table_name,field_id,event_id")
          .all()
      ).toEqual(unknownBefore);
      expect(right.db.prepare("SELECT * FROM details").all()).toEqual([]);
      expect(right.db.prepare("SELECT * FROM replica_reference_index_state").all()).toEqual(
        originalReferenceState
      );
      expect(right.db.prepare("SELECT profile_hash FROM replica_state").get()).toEqual({
        profile_hash: previous.hash,
      });
      expect(originals()).toEqual(originalEvents);
      expect(right.db.prepare("SELECT * FROM replica_outbox ORDER BY event_id").all()).toEqual(
        originalOutbox
      );
      right.db.exec("DROP TRIGGER fail_unpack");
      older = await ReplicaStore.open(
        right,
        { ...configuration, actor: "old-device" },
        { ...policies, details: {} },
        undefined,
        undefined,
        {},
        { ...options, previousProfiles: [previous], initialization: "resume" }
      );
      expect(right.db.prepare("SELECT count(*) AS n FROM replica_unknown_state").get()).toEqual({
        n: 0n,
      });
      expect(
        right.db.prepare("SELECT title,hex(extra) AS extra FROM entries ORDER BY id").all()
      ).toEqual(left.db.prepare("SELECT title,hex(extra) AS extra FROM entries ORDER BY id").all());
      expect(right.db.prepare("SELECT hex(payload) AS payload FROM details").get()).toEqual({
        payload: "FEFF0001",
      });
      expect(canonicalJson(older.logicalRows())).toBe(canonicalJson(newer.logicalRows()));
      expect(originals()).toEqual(originalEvents);
      expect(right.db.prepare("SELECT * FROM replica_outbox ORDER BY event_id").all()).toEqual(
        originalOutbox
      );
      const directory = resolve("../../output/replica-business/additive-schema", randomUUID());
      mkdirSync(directory, { recursive: true });
      writeFileSync(`${directory}/unknown.db`, unknownImage);
      writeFileSync(`${directory}/left.db`, standaloneImage(left.db.serialize()));
      writeFileSync(`${directory}/right.db`, standaloneImage(right.db.serialize()));
      writeFileSync(
        `${directory}/inputs.json`,
        JSON.stringify(
          {
            platform,
            expected: {
              titles: ["from-old", "created-old"],
              extra: "00FFFE80",
              payload: "FEFF0001",
              unknown: 0,
            },
            originalEvents: originalEvents.map(row => row),
            originalOutbox,
          },
          (_, value) => (typeof value === "bigint" ? String(value) : value)
        )
      );
      console.log(`ADDITIVE_SCHEMA_AUDIT=${directory}`);
    } finally {
      newer.close({ keepDatabase: true });
      older.close({ keepDatabase: true });
      left.close();
      right.close();
    }
  });

function memoryRelay() {
  const objects = new Map<string, Uint8Array>(),
    puts: string[] = [];
  const provider = {
    async get(name: string) {
      return objects.get(name)?.slice();
    },
    async putImmutable(name: string, bytes: Uint8Array) {
      const saved = objects.get(name);
      if (saved && Buffer.compare(Buffer.from(saved), Buffer.from(bytes)))
        throw new Error("immutable conflict");
      puts.push(name);
      objects.set(name, bytes.slice());
    },
    async list(prefix: string) {
      return { names: [...objects.keys()].filter(name => name.startsWith(prefix)).sort() };
    },
  };
  return { objects, puts, provider };
}

it.each([
  ["node", "history"],
  ["wasm", "history"],
  ["node", "descriptor"],
  ["node", "resume"],
  ["node", "mixed"],
] as const)(
  "%s 从 %s 补齐离线跳过的规则，重放积压和依赖并保留本机修改",
  async (platform, route) => {
    const { AutomaticReplicaSync } = await import("@tau/database-replication/transport");
    const { encodeReplicaSchemaHistory } = await import("@tau/database-replication/schema-history");
    const { objects, provider } = memoryRelay();
    const runtime = platform === "wasm" ? await WasmReplicaRuntime.create() : undefined;
    const left = runtime ? runtime.open() : new ReplicaDriver(),
      right = runtime ? runtime.open() : new ReplicaDriver();
    left.db.exec(base);
    right.db.exec(base + ";DELETE FROM entries");
    const configuration = { source: "offline", epoch: "branch", actor: "sender" };
    const receiver = { ...configuration, actor: "receiver" };
    let a = await ReplicaStore.open(
      left,
      configuration,
      policies,
      undefined,
      undefined,
      {},
      options
    );
    let b = await ReplicaStore.open(
      right,
      receiver,
      policies,
      a.checkpoint(),
      undefined,
      {},
      options
    );
    const original = a.profile;
    const scope = { schemaRevision: 1, profile: original.hash };
    const sync = async (store: ReplicaStore, revision: number) => {
      const channel = new AutomaticReplicaSync(store, provider, revision, 60000, undefined, scope);
      try {
        await channel.syncNow();
      } finally {
        await channel.stop();
      }
    };
    try {
      await sync(a, 1);
      a.close({ keepDatabase: true });
      b.close({ keepDatabase: true });
      for (const driver of [left, right])
        driver.db.exec("ALTER TABLE entries ADD COLUMN extra TEXT");
      const resume = {
        ...options,
        previousProfiles: [original],
        initialization: "resume" as const,
      };
      a = await ReplicaStore.open(left, configuration, policies, undefined, undefined, {}, resume);
      const intermediate = a.profile;
      // 旧端离线跨过一个版本，积压超过一次接纳的页长。
      for (let i = 0; i < 70; i++)
        a.write(db =>
          db.prepare("INSERT INTO entries(title,extra) VALUES(?,?)").run("offline", String(i))
        );
      const frames = a.frames();
      a.close({ keepDatabase: true });
      for (const driver of [left, right])
        driver.db.exec("CREATE INDEX entries_title ON entries(title)");
      a = await ReplicaStore.open(
        left,
        configuration,
        policies,
        undefined,
        undefined,
        {},
        {
          ...resume,
          previousProfiles: [original, intermediate],
          schemaHistory: async (_db, profile) =>
            (
              await encodeReplicaSchemaHistory({
                ...configuration,
                steps: [
                  { schemaRevision: 1, profile: original },
                  { schemaRevision: 2, profile: intermediate },
                  { schemaRevision: 3, profile },
                ],
              })
            ).bytes,
        }
      );
      b = await ReplicaStore.open(right, receiver, policies, undefined, undefined, {}, resume);
      a.write(db => db.exec("UPDATE entries SET title='follow-up' WHERE extra='0'"));
      await sync(a, 3);
      const channel = new AutomaticReplicaSync(
        b,
        provider,
        3,
        60000,
        undefined,
        scope,
        b.diagnostics
      );
      try {
        if (route === "mixed") {
          // 前一页的未知指纹不能挤掉后续可恢复的规则。
          const event = a.readStoredFrame(frames[0]).event;
          for (let i = 0; i < 64; i++) {
            const unknown = encodeReplicaEvent({
              ...event,
              profile: i.toString(16).padStart(64, "0"),
            });
            expect(await b.receive(unknown)).toBe("incompatible");
          }
        }
        for (const frame of frames) expect(await b.receive(frame)).toBe("incompatible");
        b.write(db => db.exec("INSERT INTO entries(title) VALUES('local')"));
        if (route !== "descriptor") {
          // 旧客户端没有独立发布过中间版本，其他资料库的同一套规则也不能作为本库见证。
          for (const name of objects.keys())
            if (name.includes(intermediate.hash)) objects.delete(name);
          const history = [...objects.entries()].find(([name]) =>
            name.includes("/schema-history/")
          );
          if (!history) throw new Error("来源未发布历史");
          objects.delete(history[0]);
          const unrelated = await encodeReplicaSchemaHistory({
            source: "other",
            epoch: configuration.epoch,
            steps: [
              { schemaRevision: 1, profile: original },
              { schemaRevision: 2, profile: intermediate },
              { schemaRevision: 3, profile: a.profile },
            ],
          });
          objects.set(
            channel.libraryRoot + "schema-history/" + unrelated.hash + ".json",
            unrelated.bytes
          );
          await expect(channel.start()).rejects.toThrow();
          expect(b.backlog()).toMatchObject({ incompatible: true, waiting: true });
          expect(
            right.db.prepare("SELECT title FROM entries ORDER BY title").pluck().all()
          ).toEqual(["local", "original"]);
          expect(b.peerPosition().settled).toBe(false);
          objects.set(...history);
          if (route === "resume") {
            // 暂停时传输会话被销毁，但资料库仍持有读到末尾的复查游标。
            await channel.stop();
            const resumed = new AutomaticReplicaSync(b, provider, 3, 60000, undefined, scope);
            try {
              await resumed.start();
            } finally {
              await resumed.stop();
            }
          } else if (route === "mixed") {
            await expect(channel.flush()).rejects.toThrow();
            expect(b.peerPosition().settled).toBe(false);
          } else await channel.flush();
        } else {
          for (const name of objects.keys())
            if (name.includes("/schema-history/")) objects.delete(name);
          await channel.start();
        }
      } finally {
        await channel.stop();
      }
      expect(b.backlog()).toMatchObject({
        incompatible: route === "mixed",
        waiting: false,
        conflict: false,
      });
      const records = () =>
        right.db
          .prepare("SELECT title,extra FROM entries WHERE title<>'original' ORDER BY title,extra")
          .all();
      const expected = left.db
        .prepare(
          "SELECT title,extra FROM entries WHERE title<>'original' UNION ALL SELECT 'local',NULL ORDER BY title,extra"
        )
        .all();
      expect(records()).toEqual(expected);
      expect(expected).toContainEqual({ title: "follow-up", extra: "0" });
      const known = right.db
        .prepare("SELECT payload FROM replica_inbox WHERE status='known'")
        .pluck()
        .all()
        .map(bytes => Buffer.from(bytes as Uint8Array).toString("hex"));
      expect(known).toEqual(
        expect.arrayContaining(frames.map(frame => Buffer.from(frame).toString("hex")))
      );
      b.close({ keepDatabase: true });
      b = await ReplicaStore.open(right, receiver, policies, undefined, undefined, {}, resume);
      b.assertOriginalReplay();
      expect(records()).toEqual(expected);
    } finally {
      a.close();
      b.close();
    }
  }
);

it("正式自动收发在同epoch保持双版本实时同步、旧对象不重发且重开0 PUT，破坏性代次保留队列并停同步", async () => {
  const { AutomaticReplicaSync } = await import("@tau/database-replication/transport");
  const { objects, provider, puts } = memoryRelay();
  const left = new ReplicaDriver(),
    right = new ReplicaDriver();
  left.db.exec(base);
  right.db.exec(base);
  right.db.exec("DELETE FROM entries");
  const configuration = {
    source: "additive-automatic",
    epoch: "library-epoch",
    actor: "new-device",
  };
  let a = await ReplicaStore.open(left, configuration, policies, undefined, undefined, {}, options);
  const oldProfile = a.profile,
    checkpoint = a.checkpoint();
  const b = await ReplicaStore.open(
    right,
    { ...configuration, actor: "old-device" },
    policies,
    checkpoint,
    undefined,
    {},
    options
  );
  // 已发布的v1对象留在原命名空间；启用epoch轨道不能再发布一遍旧事件。
  a.write(db => db.exec("UPDATE entries SET title='legacy-unconfirmed'"));
  const legacy = new AutomaticReplicaSync(
    {
      ...{
        configuration: a.configuration,
        protocolEpoch: a.protocolEpoch,
        compatibleReadEpochs: a.compatibleReadEpochs,
        schemaMaterial: a.schemaMaterial.bind(a),
        acceptSchema: a.acceptSchema.bind(a),
        profile: a.profile,
        checkpointSource: () => a.checkpointSource(),
        publicationCheckpointSource: () => a.publicationCheckpointSource(),
        frames: () => a.frames(),
        framesPage: a.framesPage.bind(a),
        receive: (bytes: Uint8Array) => a.receive(bytes),
        reconcile: () => a.reconcile(),
        knownEncodings: (hashes: readonly string[]) => a.knownEncodings(hashes),
        backlog: () => a.backlog(),
        onCommitted: a.onCommitted.bind(a),
      },
    },
    provider,
    1,
    600000
  );
  await legacy.start();
  await legacy.stop();
  expect(legacy.status.phase).toBe("stopped");
  const originalObjects = new Map(
    [...objects].map(([name, bytes]) => [name, Buffer.from(bytes).toString("hex")])
  );
  a.close({ keepDatabase: true });
  left.db.exec(addition);
  a = await ReplicaStore.open(
    left,
    configuration,
    { ...policies, details: {} },
    undefined,
    undefined,
    {},
    { ...options, previousProfiles: [oldProfile], initialization: "resume" }
  );
  const origin = { schemaRevision: 1, profile: oldProfile.hash };
  let syncA = new AutomaticReplicaSync(a, provider, 2, 600000, undefined, origin);
  let syncB = new AutomaticReplicaSync(b, provider, 1, 600000, undefined, origin);
  try {
    puts.length = 0;
    await syncA.start();
    await syncB.start();
    await syncA.flush();
    expect(syncA.status.phase).toBe("idle");
    expect(syncB.status.phase).toBe("idle");
    expect(puts.filter(name => name.endsWith(".bin") && name.includes("/events/"))).toEqual([]);
    a.write(db =>
      db.exec(
        "UPDATE entries SET title='automatic-new',extra=x'00FFFE7F';INSERT INTO details(owner,payload)VALUES(1,x'FEFF0001')"
      )
    );
    await syncA.flush();
    await syncB.flush();
    expect(syncB.status.phase).toBe("idle");
    expect(right.db.prepare("SELECT title FROM entries").get()).toEqual({ title: "automatic-new" });
    b.write(db => db.exec("UPDATE entries SET title='automatic-old'"));
    await syncB.flush();
    await syncA.flush();
    expect(syncA.status.phase).toBe("idle");
    expect(left.db.prepare("SELECT title,hex(extra) AS extra FROM entries").get()).toEqual({
      title: "automatic-old",
      extra: "00FFFE7F",
    });
    expect(right.db.prepare("SELECT count(*) AS n FROM replica_unknown_state").get()).toEqual({
      n: 2n,
    });
    await syncA.stop();
    await syncB.stop();
    puts.length = 0;
    syncA = new AutomaticReplicaSync(a, provider, 2, 600000, undefined, origin);
    syncB = new AutomaticReplicaSync(b, provider, 1, 600000, undefined, origin);
    await syncA.start();
    await syncB.start();
    expect(syncA.status.phase).toBe("idle");
    expect(syncB.status.phase).toBe("idle");
    expect(puts).toEqual([]);
    for (const [name, bytes] of originalObjects) {
      const saved = objects.get(name);
      if (!saved) throw new Error("旧对象被删除");
      expect(Buffer.from(saved).toString("hex")).toBe(bytes);
    }
    const retained = right.db.prepare("SELECT * FROM replica_outbox ORDER BY event_id").all();
    objects.set(
      `${syncB.libraryRoot}schema/epoch-2/3/${a.profile.hash}.json`,
      new TextEncoder().encode("{}")
    );
    await expect(syncB.flush()).rejects.toThrow("REPLICA_PROTOCOL_EPOCH_REQUIRED");
    expect(syncB.status.phase).toBe("error");
    expect(syncB.status.error).toContain("REPLICA_PROTOCOL_EPOCH_REQUIRED");
    expect(right.db.prepare("SELECT * FROM replica_outbox ORDER BY event_id").all()).toEqual(
      retained
    );
  } finally {
    await syncA.stop();
    await syncB.stop();
    a.close();
    b.close();
  }
});

it("旧端删除未知子表的父行后升级，按相同约束重新收敛并保留删除输入与独立后继业务", async () => {
  const left = new ReplicaDriver(),
    right = new ReplicaDriver();
  left.db.exec(base);
  right.db.exec(base);
  right.db.exec("DELETE FROM entries");
  const configuration = { source: "additive-constraints", epoch: "epoch", actor: "new" };
  let a = await ReplicaStore.open(left, configuration, policies, undefined, undefined, {}, options);
  const previous = a.profile;
  let b = await ReplicaStore.open(
    right,
    { ...configuration, actor: "old" },
    policies,
    a.checkpoint(),
    undefined,
    {},
    options
  );
  try {
    a.close({ keepDatabase: true });
    left.db.exec(addition);
    a = await ReplicaStore.open(
      left,
      configuration,
      { ...policies, details: {} },
      undefined,
      undefined,
      {},
      { ...options, previousProfiles: [previous], initialization: "resume" }
    );
    b.acceptSchema({
      protocolEpoch: 1,
      schemaRevision: 2,
      profileHash: a.profile.hash,
      material: await a.schemaMaterial(),
    });
    a.write(db => db.exec("INSERT INTO details(owner,payload)VALUES(1,x'0041FF')"));
    for (const frame of a.frames()) expect(await b.receive(frame)).toBe("known");
    b.reconcile();
    b.write(db => db.exec("DELETE FROM entries"));
    b.write(db => db.exec("INSERT INTO entries(title)VALUES('independent-after-delete')"));
    const original = right.db
      .prepare("SELECT id,hex(payload) AS payload FROM replica_events ORDER BY id")
      .all();
    for (const frame of b.frames()) expect(await a.receive(frame)).toBe("known");
    a.reconcile();
    expect(a.outcomes().filter(outcome => outcome.status === "conflict")).toHaveLength(1);
    expect(left.db.prepare("SELECT title FROM entries ORDER BY title").all()).toEqual([
      { title: "independent-after-delete" },
      { title: "original" },
    ]);
    b.close({ keepDatabase: true });
    right.db.exec(addition);
    b = await ReplicaStore.open(
      right,
      { ...configuration, actor: "old" },
      { ...policies, details: {} },
      undefined,
      undefined,
      {},
      { ...options, previousProfiles: [previous], initialization: "resume" }
    );
    expect(canonicalJson(b.logicalRows())).toBe(canonicalJson(a.logicalRows()));
    expect(b.outcomes().filter(outcome => outcome.status === "conflict")).toHaveLength(1);
    expect(
      right.db.prepare("SELECT id,hex(payload) AS payload FROM replica_events ORDER BY id").all()
    ).toEqual(original);
    expect(right.db.prepare("SELECT count(*) AS n FROM replica_unknown_state").get()).toEqual({
      n: 0n,
    });
  } finally {
    a.close();
    b.close();
  }
});

it("旧版自动资源调度延后仅被未知业务持有的新附件，已知共享持有出现后立即接管且保留基线原件", async () => {
  const { replicaResourceFactSql } = await import("@tau/database-replication/resource-facts");
  const left = new ReplicaDriver(),
    right = new ReplicaDriver();
  const initial = `CREATE TABLE resource_blobs(id TEXT PRIMARY KEY NOT NULL,manifest TEXT);
CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,attachment TEXT REFERENCES resource_blobs(id));
INSERT INTO resource_blobs VALUES('${"a".repeat(64)}','baseline');INSERT INTO entries VALUES(1,NULL)`;
  left.db.exec(initial);
  right.db.exec(initial);
  right.db.exec("DELETE FROM entries;DELETE FROM resource_blobs");
  const configuration = { source: "unknown-resources", epoch: "epoch", actor: "new" };
  let a = await ReplicaStore.open(left, configuration, {}, undefined, undefined, {}, options);
  const previous = a.profile;
  let b = await ReplicaStore.open(
    right,
    { ...configuration, actor: "old" },
    {},
    a.checkpoint(),
    undefined,
    {},
    options
  );
  const newTable =
    "CREATE TABLE details(id INTEGER PRIMARY KEY AUTOINCREMENT,attachment TEXT NOT NULL REFERENCES resource_blobs(id))";
  const eligible = (id: string) =>
    Boolean(right.db.prepare(`SELECT 1 WHERE ${replicaResourceFactSql(right.db, "?")}`).get(id));
  const deliver = async () => {
    for (const frame of a.frames()) expect(await b.receive(frame)).toBe("known");
    b.reconcile();
  };
  try {
    a.close({ keepDatabase: true });
    left.db.exec(newTable);
    a = await ReplicaStore.open(
      left,
      configuration,
      {},
      undefined,
      undefined,
      {},
      { ...options, previousProfiles: [previous], initialization: "resume" }
    );
    b.acceptSchema({
      protocolEpoch: 1,
      schemaRevision: 2,
      profileHash: a.profile.hash,
      material: await a.schemaMaterial(),
    });
    a.write(db =>
      db.exec(
        `INSERT INTO resource_blobs VALUES('${"b".repeat(64)}','future');INSERT INTO details(attachment)VALUES('${"b".repeat(64)}')`
      )
    );
    await deliver();
    expect(eligible("a".repeat(64))).toBe(true);
    expect(eligible("b".repeat(64))).toBe(false);
    a.write(db =>
      db.exec(`INSERT INTO resource_blobs VALUES('${"c".repeat(64)}','arrived-before-owner')`)
    );
    await deliver();
    expect(eligible("c".repeat(64))).toBe(false);
    a.write(db => db.exec(`UPDATE entries SET attachment='${"c".repeat(64)}'`));
    await deliver();
    expect(eligible("c".repeat(64))).toBe(true);
    expect(eligible("b".repeat(64))).toBe(false);
    a.write(db => db.exec(`UPDATE entries SET attachment='${"b".repeat(64)}'`));
    await deliver();
    expect(eligible("b".repeat(64))).toBe(true);
    expect(right.db.prepare("SELECT count(*) AS n FROM replica_unknown_state").get()).toEqual({
      n: 1n,
    });
    b.close({ keepDatabase: true });
    right.db.exec(newTable);
    b = await ReplicaStore.open(
      right,
      { ...configuration, actor: "old" },
      {},
      undefined,
      undefined,
      {},
      { ...options, previousProfiles: [previous], initialization: "resume" }
    );
    expect(eligible("b".repeat(64))).toBe(true);
    expect(right.db.prepare("SELECT count(*) AS n FROM replica_reference_index").get()).toEqual({
      n: 0n,
    });
    expect(right.db.prepare("SELECT count(*) AS n FROM replica_unknown_state").get()).toEqual({
      n: 0n,
    });
    expect(canonicalJson(b.logicalRows())).toBe(canonicalJson(a.logicalRows()));
  } finally {
    a.close();
    b.close();
  }
});

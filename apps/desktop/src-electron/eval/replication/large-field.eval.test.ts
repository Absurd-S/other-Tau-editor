import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { canonicalJson } from "@tau/db-schema/replication";
import {
  deflateReplicaFields,
  inflateReplicaFields,
  replicaFieldRoots,
  readReplicaFieldRoot,
  readReplicaFieldPage,
  type ReplicaFieldKind,
} from "@tau/database-replication/large-field";
import { ReplicaStore } from "@tau/database-replication/store";
import { AutomaticReplicaSync } from "@tau/database-replication/transport";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";

const sha = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const mb = 1024 * 1024;
it("独立规范向量能重建超大文本，缺页、乱序与超额引用均不能产生字段", () => {
  const value = { kind: "values", values: [{ kind: "text", value: "x".repeat(16 * mb + 1) }] };
  const original = Buffer.from(canonicalJson({ mutations: [{ fields: { payload: value } }] }));
  const objects = new Map<string, Uint8Array>();
  const get = (kind: ReplicaFieldKind, hash: string) => objects.get(kind + hash);
  const wire = deflateReplicaFields(original, (kind, hash, bytes) =>
    objects.set(kind + hash, bytes)
  );
  const [hash] = replicaFieldRoots(wire);
  expect(hash).toBe("aa6b069e6803f525f441099ea9c27a6eb7c119941eb20f2bf37c3c03c641473c");
  const root = readReplicaFieldRoot(get("roots", hash!)!, hash!);
  expect(root.length).toBe(16777272);
  const page = root.pages[0]!;
  const parts = readReplicaFieldPage(get("pages", page.hash)!, page.hash);
  expect(parts.at(-1)?.size).toBe(56);
  expect(sha(inflateReplicaFields(wire, get))).toBe(sha(original));
  expect(() =>
    inflateReplicaFields(wire, (kind, hash) => (kind === "pages" ? undefined : get(kind, hash)))
  ).toThrow("REPLICA_FIELD_PENDING");
  expect(() =>
    inflateReplicaFields(wire, (kind, hash) =>
      kind === "chunks" ? new Uint8Array(1) : get(kind, hash)
    )
  ).toThrow("REPLICA_FIELD_INVALID");
  const duplicate = Buffer.from(
    canonicalJson({
      mutations: Array.from({ length: 16 }, () => ({ fields: { p: { $tauField: hash } } })),
    })
  );
  const reads = new Set<string>();
  expect(() =>
    inflateReplicaFields(duplicate, (kind, hash) => {
      reads.add(kind);
      return get(kind, hash);
    })
  ).toThrow("REPLICA_FIELD_INVALID");
  expect([...reads]).toEqual(["roots"]);
}, 60000);

it.each(["node", "wasm"] as const)(
  "%s 通过普通自动同步按原事务安装超过 16 MiB 的字段，缺片期间不推进接纳水位",
  async platform => {
    const runtime = await WasmReplicaRuntime.create();
    const source = platform === "node" ? new ReplicaDriver() : runtime.open();
    const target = platform === "node" ? runtime.open() : new ReplicaDriver();
    for (const db of [source.db, target.db])
      db.exec("CREATE TABLE texts(id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL)");
    const options = { protocolEpoch: 3, compatibleReadEpochs: [1, 2] };
    const identity = { source: "large-texts", epoch: "branch" };
    const a = await ReplicaStore.open(
      source,
      { ...identity, actor: "a" },
      { texts: {} },
      undefined,
      undefined,
      {},
      options
    );
    const b = await ReplicaStore.open(
      target,
      { ...identity, actor: "b" },
      { texts: {} },
      a.checkpoint(),
      undefined,
      {},
      options
    );
    const values = new Map<string, Uint8Array>();
    let missing: string | undefined;
    const provider = {
      get: async (name: string) => (name === missing ? undefined : values.get(name)),
      async putImmutable(name: string, bytes: Uint8Array) {
        const saved = values.get(name);
        if (saved && sha(saved) !== sha(bytes)) throw new Error("immutable mismatch");
        values.set(name, bytes.slice());
      },
      async list(prefix: string, after?: string) {
        return {
          names: [...values.keys()]
            .filter(k => k.startsWith(prefix) && (!after || k > after))
            .sort(),
        };
      },
    };
    const as = new AutomaticReplicaSync(a, provider, 52, 60000);
    const bs = new AutomaticReplicaSync(b, provider, 52, 60000);
    try {
      const original = "\uFEFF" + "x".repeat(16 * mb - 2) + "\u{1F642}\u0000";
      a.write(db => db.prepare("INSERT INTO texts(body) VALUES(?)").run(original));
      const frames = a.frames();
      expect(frames.length).toBe(1);
      expect(replicaFieldRoots(frames[0]!)).toHaveLength(1);
      await as.start();
      await as.flush();
      as.stop();
      missing = [...values.keys()].find(k => k.includes("/fields/chunks/"));
      expect(missing).toBeTypeOf("string");
      await bs.start();
      await bs.flush();
      expect(target.db.prepare("SELECT count(*) FROM texts").pluck().get()).toBe(0n);
      expect(BigInt(b.peerPosition().applied.a ?? "0")).toBe(0n);
      missing = undefined;
      await bs.flush();
      const actual = target.db
        .prepare("SELECT CAST(body AS BLOB) FROM texts")
        .pluck()
        .get() as Uint8Array;
      expect(sha(actual)).toBe(sha(original));
      expect(b.peerPosition().applied.a).toBe("1");
      expect(b.frames().map(sha)).toEqual(frames.map(sha));
    } finally {
      as.stop();
      bs.stop();
      a.close();
      b.close();
    }
  },
  180000
);

it("升级前未上云的大内联 outbox 按 epoch 2 原字节续传", async () => {
  const driver = new ReplicaDriver();
  driver.db.exec("CREATE TABLE notes(id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL)");
  const scope = { source: "offline-v2", epoch: "library", actor: "old" };
  let store = await ReplicaStore.open(
    driver,
    scope,
    { notes: {} },
    undefined,
    undefined,
    {},
    { protocolEpoch: 2 }
  );
  store.write(db => db.prepare("INSERT INTO notes(body) VALUES(?)").run("q".repeat(2 * mb)));
  const [original] = store.frames();
  store.close({ keepDatabase: true });
  store = await ReplicaStore.open(
    driver,
    scope,
    { notes: {} },
    undefined,
    undefined,
    {},
    { protocolEpoch: 3, compatibleReadEpochs: [1, 2], initialization: "resume" }
  );
  const cloud = new Map<string, Uint8Array>();
  const provider = {
    async get(key: string) {
      return cloud.get(key);
    },
    async putImmutable(key: string, bytes: Uint8Array) {
      cloud.set(key, bytes.slice());
    },
    async list(prefix: string) {
      return { names: [...cloud.keys()].filter(k => k.startsWith(prefix)).sort() };
    },
  };
  const sync = new AutomaticReplicaSync(store, provider, 52, 60000);
  try {
    await sync.start();
    await sync.flush();
    const events = [...cloud.entries()].filter(([name]) => name.includes("/events/"));
    expect(events).toHaveLength(1);
    expect(events[0]![0]).toContain("/epoch-2/events/" + sha(original!));
    expect(sha(events[0]![1])).toBe(sha(original!));
    expect(store.frames().map(sha)).toEqual([sha(original!)]);
  } finally {
    sync.stop();
    store.close();
  }
}, 60000);

it("同代旧设备修改已知字段后，升级仍能从未知字段原件还原超过 16 MiB 的规范 BLOB", async () => {
  const right = (await WasmReplicaRuntime.create()).open();
  const left = new ReplicaDriver();
  const sql = "CREATE TABLE facts(id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL)";
  left.db.exec(sql + ";INSERT INTO facts(title) VALUES('initial')");
  right.db.exec(sql);
  const cfg = { source: "future-field", epoch: "branch", actor: "new" };
  const options = { protocolEpoch: 3, compatibleReadEpochs: [1, 2] };
  let a = await ReplicaStore.open(left, cfg, { facts: {} }, undefined, undefined, {}, options);
  const original = a.profile;
  let b = await ReplicaStore.open(
    right,
    { ...cfg, actor: "old" },
    { facts: {} },
    a.checkpoint(),
    undefined,
    {},
    options
  );
  const add = "ALTER TABLE facts ADD COLUMN future BLOB";
  try {
    a.close({ keepDatabase: true });
    left.db.exec(add);
    a = await ReplicaStore.open(
      left,
      cfg,
      { facts: {} },
      undefined,
      undefined,
      {},
      { ...options, previousProfiles: [original], initialization: "resume" }
    );
    b.acceptSchema({
      protocolEpoch: 3,
      schemaRevision: 2,
      profileHash: a.profile.hash,
      material: await a.schemaMaterial(),
    });
    const value = Buffer.alloc(8 * mb + 17, 128);
    value[0] = 0;
    value[value.length - 1] = 255;
    a.write(db => db.prepare("UPDATE facts SET future=?").run(value));
    const [wire] = a.frames();
    expect(replicaFieldRoots(wire!)).toHaveLength(1);
    for (const row of left.db
      .prepare("SELECT kind,lower(hex(hash)) AS hash,bytes FROM replica_field_objects")
      .iterate() as Iterable<{ kind: ReplicaFieldKind; hash: string; bytes: Uint8Array }>)
      b.writeFieldObject(row.kind, row.hash, row.bytes);
    expect(await b.receive(wire!, 3)).toBe("known");
    b.reconcile();
    const opaque = right.db
      .prepare("SELECT payload FROM replica_unknown_state")
      .pluck()
      .all() as Uint8Array[];
    expect(opaque.map(raw => JSON.parse(new TextDecoder().decode(raw)))).toEqual([
      JSON.parse(new TextDecoder().decode(wire)).mutations[0].fields.future,
    ]);
    b.write(db => db.exec("UPDATE facts SET title='offline'"));
    b.close({ keepDatabase: true });
    right.db.exec(add);
    b = await ReplicaStore.open(
      right,
      { ...cfg, actor: "old" },
      { facts: {} },
      undefined,
      undefined,
      {},
      { ...options, previousProfiles: [original], initialization: "resume" }
    );
    const actual = right.db.prepare("SELECT title,future FROM facts").get() as {
      title: string;
      future: Uint8Array;
    };
    expect(actual.title).toBe("offline");
    expect(sha(actual.future)).toBe(sha(value));
    expect(right.db.prepare("SELECT count(*) FROM replica_unknown_state").pluck().get()).toBe(0n);
    expect(b.frames().map(sha)).toContain(sha(wire!));
  } finally {
    a.close();
    b.close();
  }
}, 180000);

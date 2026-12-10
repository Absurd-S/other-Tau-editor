import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HttpReplicaProvider } from "@tau/database-replication/http-provider";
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
  expect(root.sha256).toBe("546c5888acce7821951d8308dc12902fe33a985037c95b009bf0cd534bb0b5cf");
  expect(page.hash).toBe("d7b53895b6f5a054b44b5daba2fccec88c02ee0830d5ce15d789741b0062056d");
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

it.each(["node", "wasm"] as const)(
  "%s HTTP 字节故障与延迟外键回滚不丢大字段、伪标记或原队列，冷恢复零 PUT",
  async platform => {
    const directory = mkdtempSync(join(tmpdir(), "tau-large-field-http-"));
    const runtime = await WasmReplicaRuntime.create();
    const sourceFile = join(directory, "source.db");
    let source = platform === "node" ? new ReplicaDriver({}, sourceFile) : runtime.open();
    const target = platform === "node" ? runtime.open() : new ReplicaDriver();
    const sql = `CREATE TABLE parents(id INTEGER PRIMARY KEY AUTOINCREMENT);
      CREATE TABLE texts(id INTEGER PRIMARY KEY AUTOINCREMENT,
        parent_id INTEGER REFERENCES parents(id) DEFERRABLE INITIALLY DEFERRED,
        body TEXT NOT NULL, private TEXT NOT NULL, bits BLOB NOT NULL,
        low INTEGER NOT NULL, high INTEGER NOT NULL, measure REAL NOT NULL);
      CREATE TABLE guard_parent(id INTEGER PRIMARY KEY);
      CREATE TABLE guard_child(id INTEGER REFERENCES guard_parent(id) DEFERRABLE INITIALLY DEFERRED);`;
    for (const driver of [source, target]) {
      driver.db.pragma("foreign_keys=ON");
      driver.db.exec(sql);
    }
    source.db.exec("INSERT INTO parents DEFAULT VALUES");
    const options = { protocolEpoch: 3, compatibleReadEpochs: [1, 2] };
    const identity = { source: "large-http", epoch: "branch", actor: "a" };
    const policies = {
      parents: {},
      texts: {},
      guard_parent: { scope: "local" as const },
      guard_child: { scope: "local" as const },
    };
    let a = await ReplicaStore.open(source, identity, policies, undefined, undefined, {}, options);
    const b = await ReplicaStore.open(
      target,
      { ...identity, actor: "b" },
      policies,
      a.checkpoint(),
      undefined,
      {},
      options
    );
    const cloud = new Map<string, Uint8Array>();
    const puts: string[] = [];
    let lost = true;
    let fault: "missing" | "corrupt" | "truncated" | "503" | undefined;
    let faultName: string | undefined;
    const server = createServer(async (request, response) => {
      const url = new URL(request.url!, "http://127.0.0.1");
      if (url.pathname === "/changes") {
        const names = [...cloud.keys()].filter(k =>
          k.startsWith(url.searchParams.get("prefix") ?? "")
        );
        const offset = Number(url.searchParams.get("cursor") ?? 0);
        const end = Math.min(names.length, offset + 256);
        response.end(
          JSON.stringify({
            names: names.slice(offset, end),
            cursor: String(end),
            hasMore: end < names.length,
          })
        );
        return;
      }
      if (url.pathname === "/objects") {
        const prefix = url.searchParams.get("prefix") ?? "";
        const after = url.searchParams.get("after") ?? "";
        const names = [...cloud.keys()].filter(k => k.startsWith(prefix) && k > after).sort();
        response.end(
          JSON.stringify({
            names: names.slice(0, 256),
            ...(names.length > 256 ? { next: names[255] } : {}),
          })
        );
        return;
      }
      const name = decodeURIComponent(url.pathname.slice("/objects/".length));
      if (request.method === "PUT") {
        const parts: Buffer[] = [];
        for await (const part of request) parts.push(Buffer.from(part));
        const bytes = Buffer.concat(parts);
        const previous = cloud.get(name);
        if (previous && sha(previous) !== sha(bytes)) {
          response.writeHead(409);
          response.end();
          return;
        }
        puts.push(name);
        cloud.set(name, bytes);
        if (lost && name.includes("/fields/chunks/")) {
          lost = false;
          response.destroy();
          return;
        }
        response.end();
        return;
      }
      let bytes = cloud.get(name);
      if (name === faultName) {
        if (fault === "503") {
          response.writeHead(503);
          response.end();
          return;
        }
        if (fault === "missing") bytes = undefined;
        if (bytes && fault === "corrupt") {
          bytes = Uint8Array.from(bytes);
          bytes[bytes.length >> 1]! ^= 1;
        }
        if (bytes && fault === "truncated") bytes = bytes.subarray(0, bytes.length - 1);
      }
      response.writeHead(bytes ? 200 : 404);
      response.end(bytes);
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("HTTP fixture unavailable");
    const provider = new HttpReplicaProvider(`http://127.0.0.1:${address.port}`, "test-only");
    let as = new AutomaticReplicaSync(a, provider, 52, 60000);
    const bs = new AutomaticReplicaSync(b, provider, 52, 60000);
    try {
      // The first four-byte character straddles a 1 MiB field boundary.
      const prefixBytes = Buffer.byteLength(
        '{"kind":"values","values":[{"kind":"text","value":"\uFEFF'
      );
      const body = "\uFEFF" + "x".repeat(mb - prefixBytes - 1) + "🙂" + "z".repeat(mb) + "\0";
      const privateValue = JSON.stringify({
        nested: { $tauField: "a".repeat(64) },
        invalid: { $tauField: "private-invalid" },
        body: '{"$tauField":"' + "b".repeat(64) + '"}',
      });
      const bits = Buffer.alloc(mb + 7);
      for (let i = 0; i < bits.length; i++) bits[i] = i % 256;
      const framesBefore = a.frames().map(sha);
      expect(() =>
        a.write(db => {
          db.prepare(
            "INSERT INTO texts(parent_id,body,private,bits,low,high,measure) VALUES(1,?,?,?,?,?,?)"
          ).run(body, privateValue, bits, -9223372036854775808n, 9223372036854775807n, 0.125);
          db.exec("INSERT INTO guard_child VALUES(42)");
        })
      ).toThrow("FOREIGN KEY");
      expect(a.frames().map(sha)).toEqual(framesBefore);
      expect(source.db.prepare("SELECT count(*) FROM replica_field_objects").pluck().get()).toBe(
        0n
      );
      a.write(db =>
        db
          .prepare(
            "INSERT INTO texts(parent_id,body,private,bits,low,high,measure) VALUES(1,?,?,?,?,?,?)"
          )
          .run(body, privateValue, bits, -9223372036854775808n, 9223372036854775807n, 0.125)
      );
      const frames = a.frames().map(sha);
      await expect(as.start()).rejects.toThrow("fetch failed");
      expect(lost).toBe(false);
      await as.flush();
      await as.stop();
      const chunks = [...cloud.entries()].filter(([name]) => name.includes("/fields/chunks/"));
      expect(chunks.length).toBeGreaterThan(2);
      faultName = chunks.reduce((a, b) => (a[1].length < b[1].length ? a : b))[0];
      fault = "missing";
      await bs.start();
      for (const next of ["missing", "corrupt", "truncated", "503"] as const) {
        fault = next;
        if (next === "missing") await bs.flush();
        else
          await expect(bs.flush()).rejects.toThrow(
            next === "503" ? "REPLICA_HTTP_503" : "REPLICA_FIELD_INVALID"
          );
        expect(target.db.prepare("SELECT count(*) FROM texts").pluck().get()).toBe(0n);
        expect(BigInt(b.peerPosition().applied.a ?? "0")).toBe(0n);
        expect(a.frames().map(sha)).toEqual(frames);
      }
      fault = undefined;
      target.db.exec(`CREATE TEMP TRIGGER fail_field_commit AFTER INSERT ON main.texts
        BEGIN INSERT INTO guard_child VALUES(42); END`);
      await expect(bs.flush()).rejects.toThrow("同步原生回放失败: 19");
      expect(target.db.prepare("SELECT count(*) FROM texts").pluck().get()).toBe(0n);
      expect(BigInt(b.peerPosition().applied.a ?? "0")).toBe(0n);
      target.db.exec("DROP TRIGGER fail_field_commit");
      await bs.flush();
      const actual = target.db
        .prepare("SELECT CAST(body AS BLOB) body,private,bits,low,high,measure FROM texts")
        .get() as {
        body: Uint8Array;
        private: string;
        bits: Uint8Array;
        low: bigint;
        high: bigint;
        measure: number;
      };
      expect(sha(actual.body)).toBe(sha(Buffer.from(body)));
      expect(actual.private).toBe(privateValue);
      expect(sha(actual.bits)).toBe(sha(bits));
      expect([actual.low, actual.high, actual.measure]).toEqual([
        -9223372036854775808n,
        9223372036854775807n,
        0.125,
      ]);
      expect(b.peerPosition().applied.a).toBe("1");
      await bs.stop();
      const image = platform === "wasm" ? source.db.serialize() : undefined;
      a.close();
      source = image ? runtime.open(image) : new ReplicaDriver({}, sourceFile);
      a = await ReplicaStore.open(
        source,
        identity,
        policies,
        undefined,
        undefined,
        {},
        { ...options, initialization: "resume" }
      );
      const before = puts.length;
      as = new AutomaticReplicaSync(a, provider, 52, 60000);
      await as.start();
      await as.flush();
      expect(puts.slice(before)).toEqual([]);
      expect(a.frames().map(sha)).toEqual(frames);
    } finally {
      await as.stop();
      await bs.stop();
      a.close();
      b.close();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      rmSync(directory, { recursive: true, force: true });
    }
  },
  180000
);

it.each([
  ["node", true],
  ["node", false],
  ["wasm", true],
  ["wasm", false],
] as const)(
  "%s 已发布 epoch2 检查点（本地回执 %s）升级不重发任何基线字节，空 epoch3 端仍可加入",
  async (platform, retainedReceipt) => {
    const runtime = await WasmReplicaRuntime.create();
    const driver = platform === "node" ? new ReplicaDriver() : runtime.open();
    const sql = "CREATE TABLE notes(id INTEGER PRIMARY KEY AUTOINCREMENT,body TEXT NOT NULL)";
    driver.db.exec(sql);
    const original = "\uFEFF" + "z".repeat(2 * mb) + "\0";
    driver.db.prepare("INSERT INTO notes(body)VALUES(?)").run(original);
    const scope = { source: "epoch2-published", epoch: "branch", actor: "a" },
      policies = { notes: {} };
    let store = await ReplicaStore.open(
      driver,
      scope,
      policies,
      undefined,
      undefined,
      {},
      { protocolEpoch: 2 }
    );
    const cloud = new Map<string, Uint8Array>(),
      puts: string[] = [];
    const provider = {
      get: async (name: string) => cloud.get(name),
      async putImmutable(name: string, bytes: Uint8Array) {
        puts.push(name);
        cloud.set(name, Uint8Array.from(bytes));
      },
      async list(prefix: string, after?: string) {
        return {
          names: [...cloud.keys()]
            .filter(k => k.startsWith(prefix) && (!after || k > after))
            .sort(),
        };
      },
    };
    let sync = new AutomaticReplicaSync(store, provider, 1, 60000);
    let joined: ReplicaStore | undefined;
    try {
      await sync.start();
      await sync.stop();
      const old = new Map([...cloud].map(([name, bytes]) => [name, sha(bytes)]));
      store.close({ keepDatabase: true });
      if (!retainedReceipt) {
        const checkpoint = JSON.parse(
          Buffer.from(
            driver.db.prepare("SELECT checkpoint FROM replica_state").pluck().get() as Uint8Array
          ).toString("utf8")
        );
        delete checkpoint.publicationReceipt;
        driver.db
          .prepare("UPDATE replica_state SET checkpoint=?")
          .run(Buffer.from(canonicalJson(checkpoint)));
      }
      store = await ReplicaStore.open(
        driver,
        scope,
        policies,
        undefined,
        undefined,
        {},
        { protocolEpoch: 3, compatibleReadEpochs: [1, 2], initialization: "resume" }
      );
      const before = puts.length;
      sync = new AutomaticReplicaSync(store, provider, 1, 60000);
      await sync.start();
      await sync.stop();
      expect(
        puts
          .slice(before)
          .filter(
            name =>
              /\/(?:checkpoint(?:-parts)?|fields)\//.test(name) || name.endsWith("/checkpoint.json")
          )
      ).toEqual([]);
      for (const [name, hash] of old) expect(sha(cloud.get(name)!)).toBe(hash);
      const { readReplicaJoinSource } = await import("@tau/database-replication/rollup-join");
      const checkpoint = await readReplicaJoinSource(
        provider,
        {
          sourceId: scope.source,
          epoch: scope.epoch,
          profileHash: store.profile.hash,
          schemaRevision: 1,
        },
        store.profile,
        1,
        3,
        undefined,
        [1, 2]
      );
      if (!("header" in checkpoint)) throw new Error("旧轨首次加入意外返回滚动材料");
      const target = platform === "node" ? runtime.open() : new ReplicaDriver();
      target.db.exec(sql);
      joined = await ReplicaStore.open(
        target,
        { ...scope, actor: "new" },
        policies,
        checkpoint,
        undefined,
        {},
        { protocolEpoch: 3, compatibleReadEpochs: [1, 2] }
      );
      expect(
        sha(target.db.prepare("SELECT CAST(body AS BLOB) FROM notes").pluck().get() as Uint8Array)
      ).toBe(sha(original));
    } finally {
      await sync.stop();
      store.close();
      joined?.close();
    }
  },
  60000
);

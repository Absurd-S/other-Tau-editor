// @vitest-environment node
import { afterEach, expect, it } from "vitest";
import * as Y from "yjs";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { standardReplicaCodecs, yjsUpdateReplicaCodec } from "@tau/collaboration/replication";
import {
  canonicalJson,
  readReference,
  readObject,
  nativeValue,
  type ReplicaCheckpoint,
  type ReplicaValueCodec,
  type RowReference,
  type TablePolicy,
} from "@tau/db-schema/replication";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { ReplicaStore } from "@tau/database-replication/store";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { contentLinkReplicationPolicy } from "@tau/db-schema/schema/main/20_content.replication";
import { binding, exchange, namespace } from "./fixture";
import { openRustReplicaPeer } from "./rust-peer-fixture";
import { NativeReplicaEndpoint } from "../../main/modules/database-replication/native-endpoint";
import metadata from "@tau/db-schema/schema/main/54_replication.sql?raw";

const codec: ReplicaValueCodec = {
  ...yjsUpdateReplicaCodec,
  references(value) {
    if (value.kind !== "values" || value.values.length !== 1)
      throw new Error("binary state required");
    const state = nativeValue(value.values[0]);
    if (!(state instanceof Uint8Array)) throw new Error("binary state required");
    const doc = new Y.Doc({ gc: false });
    try {
      Y.applyUpdate(doc, state);
      if (doc.store.pendingStructs || doc.store.pendingDs)
        throw new Error("incomplete reference state");
      return [...doc.getMap("references").values()].map(value => ({
        target: readReference(readObject(value).target),
        required: true,
      }));
    } finally {
      doc.destroy();
    }
  },
};
const schema =
  "CREATE TABLE IF NOT EXISTS targets(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT NOT NULL);CREATE TABLE IF NOT EXISTS documents(id TEXT NOT NULL PRIMARY KEY,state BLOB NOT NULL);";
const policies: Record<string, TablePolicy> = {
  documents: {
    codecs: { state: "referenced-yjs@1" },
    codecReferences: { state: [{ targetTable: "targets", required: true }] },
  },
};
const stores: ReplicaStore[] = [],
  directories: string[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) if (store.driver.db.open) store.close();
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});
async function peer(
  checkpoint?: ReplicaCheckpoint,
  actor: string = randomUUID(),
  filename = ":memory:",
  fullReplay = false
) {
  const driver = new ReplicaDriver({ nativeBinding: binding }, filename);
  driver.db.exec(schema);
  const store = await ReplicaStore.open(
    driver,
    { ...namespace, actor },
    policies,
    checkpoint,
    undefined,
    { "referenced-yjs@1": codec },
    { eventWindow: fullReplay ? false : undefined }
  );
  stores.push(store);
  store.reconcile();
  return store;
}
function target(store: ReplicaStore, title: string): RowReference {
  store.write(db => db.prepare("INSERT INTO targets(title)VALUES(?)").run(title));
  const row = store
    .logicalRows()
    .find(
      row =>
        row.ref.table === "targets" &&
        row.fields.title?.value.kind === "values" &&
        row.fields.title.value.values[0]?.kind === "text" &&
        row.fields.title.value.values[0].value === title
    );
  if (!row) throw new Error("missing target");
  return row.ref;
}
function save(store: ReplicaStore, doc: Y.Doc, id = "body") {
  store.write(db =>
    db
      .prepare(
        "INSERT INTO documents VALUES(?,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state"
      )
      .run(id, Buffer.from(Y.encodeStateAsUpdate(doc)))
  );
}
function restore(store: ReplicaStore, id = "body") {
  const doc = new Y.Doc({ gc: false });
  const state = store.driver.db.prepare("SELECT state FROM documents WHERE id=?").pluck().get(id);
  if (state) Y.applyUpdate(doc, state as Buffer);
  return doc;
}

it("二进制引用携带目标事务依赖，目标迟到时等待且独立事务继续", async () => {
  const left = await peer(),
    right = await peer(left.checkpoint());
  const ref = target(left, "real target"),
    doc = new Y.Doc({ gc: false });
  try {
    doc.getMap("references").set("embed", { target: ref });
    save(left, doc);
  } finally {
    doc.destroy();
  }
  left.write(db => db.prepare("INSERT INTO targets(title)VALUES('independent')").run());
  const frames = left.frames();
  await right.receive(frames[1]);
  await right.receive(frames[2]);
  right.reconcile();
  expect(right.driver.db.prepare("SELECT count(*) FROM documents").pluck().get()).toBe(0n);
  expect(right.driver.db.prepare("SELECT title FROM targets").pluck().all()).toEqual([
    "independent",
  ]);
  expect(right.backlog().waiting).toBe(true);
  await right.receive(frames[0]);
  right.reconcile();
  expect(right.backlog().waiting).toBe(false);
  expect(right.logicalRows()).toEqual(left.logicalRows());
  expect(
    right.driver.db.prepare("SELECT id FROM targets WHERE title='real target'").pluck().get()
  ).not.toBe(
    left.driver.db.prepare("SELECT id FROM targets WHERE title='real target'").pluck().get()
  );
});

it("载荷遗漏依赖或未声明类型被隔离，不能用空清单绕过正文引用", async () => {
  const left = await peer(),
    checkpoint = left.checkpoint(),
    ref = target(left, "target"),
    doc = new Y.Doc({ gc: false });
  try {
    doc.getMap("references").set("embed", { target: ref });
    save(left, doc);
  } finally {
    doc.destroy();
  }
  for (const unexpected of [false, true]) {
    const right = await peer(checkpoint);
    const event = JSON.parse(Buffer.from(left.frames()[1]).toString());
    const field = event.mutations.find(
      (mutation: { row: RowReference }) => mutation.row.table === "documents"
    ).fields.state;
    field.references = unexpected
      ? [{ target: { ...ref, table: "documents" }, required: true }]
      : [];
    await right.receive(left.frames()[0]);
    await right.receive(Buffer.from(canonicalJson(event)));
    right.reconcile();
    expect(right.driver.db.prepare("SELECT count(*) FROM documents").pluck().get()).toBe(0n);
    expect(unexpected ? right.backlog().invalid : right.backlog().conflict).toBe(true);
  }
});

it("加入检查点必须从完整二进制复核引用，不能接受被删去的清单", async () => {
  const source = await peer(),
    ref = target(source, "target"),
    doc = new Y.Doc({ gc: false });
  try {
    doc.getMap("references").set("embed", { target: ref });
    save(source, doc);
  } finally {
    doc.destroy();
  }
  const original = { ...source.checkpoint(), rows: source.logicalRows() };
  const checkpoint: ReplicaCheckpoint = {
    ...original,
    rows: original.rows.map(row =>
      row.ref.table !== "documents"
        ? row
        : {
            ...row,
            fields: {
              ...row.fields,
              state: { ...row.fields.state, value: { ...row.fields.state.value, references: [] } },
            },
          }
    ),
  };
  const row = checkpoint.rows.find(row => row.ref.table === "documents");
  if (!row || row.fields.state.value.kind !== "values") throw new Error("缺少检查点正文");
  const driver = new ReplicaDriver({ nativeBinding: binding });
  driver.db.exec(schema);
  try {
    await expect(
      ReplicaStore.open(
        driver,
        { ...namespace, actor: "forged-checkpoint" },
        policies,
        checkpoint,
        undefined,
        { "referenced-yjs@1": codec }
      )
    ).rejects.toThrow("引用清单不一致");
    expect(driver.db.prepare("SELECT id FROM documents").all()).toEqual([]);
    expect(driver.db.prepare("SELECT id FROM targets").all()).toEqual([]);
  } finally {
    driver.close();
  }
});

it.each([false, true])(
  "批量删除遇到仍被持有的目标整笔回滚，解除引用后允许删除，预建索引=%s",
  async indexed => {
    const store = await peer(),
      ref = target(store, "held"),
      doc = new Y.Doc({ gc: false });
    target(store, "free");
    if (indexed) store.prepareReferenceTarget("targets");
    try {
      doc.getMap("references").set("embed", { target: ref });
      save(store, doc);
      const frames = store.frames();
      expect(() =>
        store.write(db =>
          db.exec(
            "INSERT INTO targets(title)VALUES('rollback');DELETE FROM targets WHERE title IN ('held','free')"
          )
        )
      ).toThrow("missing-codec-reference");
      expect(store.frames()).toEqual(frames);
      expect(
        store.driver.db.prepare("SELECT title FROM targets ORDER BY title").pluck().all()
      ).toEqual(["free", "held"]);
      doc.getMap("references").delete("embed");
      store.write(db => {
        db.prepare("UPDATE documents SET state=? WHERE id='body'").run(
          Buffer.from(Y.encodeStateAsUpdate(doc))
        );
        db.exec("DELETE FROM targets WHERE title IN ('held','free')");
      });
      expect(store.driver.db.prepare("SELECT title FROM targets").all()).toEqual([]);
      const loaded = restore(store);
      try {
        expect(loaded.getMap("references").size).toBe(0);
      } finally {
        loaded.destroy();
      }
    } finally {
      doc.destroy();
    }
  }
);

it("并发添加和仅删除引用在乱序重放、重开和真实 Rust 接收后保持一致", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tau-binary-reference-"));
  directories.push(directory);
  const seed = await peer(),
    baseDoc = new Y.Doc({ gc: false });
  save(seed, baseDoc);
  baseDoc.destroy();
  const baseline = seed.checkpoint(),
    a = await peer(baseline, "a", join(directory, "a.db")),
    b = await peer(baseline, "b", join(directory, "b.db")),
    oracle = await peer(baseline, "oracle", join(directory, "oracle.db"), true);
  for (const store of [a, b, oracle]) await exchange(seed, store);
  const refs = [target(a, "from-a"), target(b, "from-b")];
  for (const [index, store] of [a, b].entries()) {
    const doc = restore(store);
    try {
      doc.getMap("references").set(`actor-${index}`, { target: refs[index] });
      save(store, doc);
    } finally {
      doc.destroy();
    }
  }
  for (const destination of [a, b, oracle])
    for (const source of [b, a]) await exchange(source, destination, true);
  for (const store of [a, b, oracle]) {
    const doc = restore(store);
    try {
      expect([...doc.getMap("references").keys()].sort()).toEqual(["actor-0", "actor-1"]);
    } finally {
      doc.destroy();
    }
  }
  const remove = restore(a);
  try {
    remove.getMap("references").delete("actor-0");
    save(a, remove);
  } finally {
    remove.destroy();
  }
  for (const destination of [b, oracle]) await exchange(a, destination, true);
  expect(a.logicalRows()).toEqual(b.logicalRows());
  expect(a.logicalRows()).toEqual(oracle.logicalRows());
  a.close();
  const reopened = await peer(undefined, "a", join(directory, "a.db"));
  expect(reopened.logicalRows()).toEqual(b.logicalRows());
  if (process.env.TAU_REPLICA_MOBILE_PEER === "1") {
    const { mkdirSync } = await import("node:fs");
    const nativeDirectory = join(directory, "native");
    mkdirSync(nativeDirectory);
    const native = await openRustReplicaPeer(nativeDirectory, schema + metadata);
    let phone: NativeReplicaEndpoint | undefined;
    try {
      phone = await NativeReplicaEndpoint.open(
        native.connection,
        { nativeBinding: binding },
        { ...namespace, actor: "native" },
        policies,
        seed.checkpoint(),
        { "referenced-yjs@1": codec }
      );
      for (const frame of b.frames().reverse()) {
        await phone.receive(frame);
        await phone.receive(frame);
      }
      await phone.reconcile();
      expect(await phone.backlog()).toEqual({
        waiting: false,
        conflict: false,
        invalid: false,
        incompatible: false,
      });
      const values = await phone.rows("SELECT state FROM documents WHERE id='body'");
      const doc = new Y.Doc({ gc: false });
      try {
        Y.applyUpdate(doc, values[0].state as Uint8Array);
        expect([...doc.getMap("references").keys()]).toEqual(["actor-1"]);
      } finally {
        doc.destroy();
      }
    } finally {
      await phone?.close();
      await native.close();
    }
  }
}, 30000);

it.runIf(process.env.TAU_CODEC_REFERENCE_STRESS === "1")(
  "多文档内嵌引用并发、缺目标和事务失败在持久副本与完整重放中收敛",
  async () => {
    const directory = resolve(
      "../../output/replica-business/codec-reference-pressure",
      randomUUID()
    );
    mkdirSync(directory, { recursive: true });
    const seed = await peer(undefined, "seed", join(directory, "seed.db")),
      ids = Array.from({ length: 32 }, (_, index) => `body-${index}`);
    for (const id of ids) {
      const doc = new Y.Doc({ gc: false });
      save(seed, doc, id);
      doc.destroy();
    }
    const baseline = seed.checkpoint(),
      peers = await Promise.all(
        [0, 1, 2].map(index =>
          peer(baseline, `actor-${index}`, join(directory, `peer-${index}.db`))
        )
      ),
      oracle = await peer(baseline, "oracle", join(directory, "oracle.db"), true);
    for (const store of [...peers, oracle]) await exchange(seed, store);
    let rollbacks = 0,
      duplicates = 0,
      delayed = 0;
    const references: RowReference[][] = [[], [], []];
    for (const [actor, store] of peers.entries())
      for (const [index, id] of ids.entries()) {
        const ref = target(store, `target-${actor}-${index}`);
        references[actor].push(ref);
        const doc = restore(store, id);
        try {
          doc.getMap("references").set(`actor-${actor}`, { target: ref });
          doc.getText("body").insert(0, `[${actor}:${index}]`);
          if (index % 4 === 0) {
            const state = store.driver.db
                .prepare("SELECT state FROM documents WHERE id=?")
                .pluck()
                .get(id),
              frames = store.frames();
            store.driver.db.exec(
              `CREATE TEMP TRIGGER fail_reference BEFORE UPDATE ON documents WHEN NEW.id='${id}' BEGIN SELECT RAISE(ABORT,'binary reference write failed');END`
            );
            expect(() => save(store, doc, id)).toThrow("binary reference write failed");
            expect(
              store.driver.db.prepare("SELECT state FROM documents WHERE id=?").pluck().get(id)
            ).toEqual(state);
            expect(store.frames()).toEqual(frames);
            store.driver.db.exec("DROP TRIGGER fail_reference");
            rollbacks++;
          }
          save(store, doc, id);
        } finally {
          doc.destroy();
        }
      }
    const withheld = new Map<ReplicaStore, Uint8Array[]>();
    for (const targetStore of [...peers, oracle]) {
      const later: Uint8Array[] = [];
      for (const source of peers)
        for (const [index, frame] of source.frames().reverse().entries()) {
          if (index % 5 === 0) {
            later.push(frame);
            delayed++;
            continue;
          }
          await targetStore.receive(frame);
          if (index % 7 === 0) {
            await targetStore.receive(frame);
            duplicates++;
          }
        }
      targetStore.reconcile();
      withheld.set(targetStore, later);
    }
    for (const store of [...peers, oracle]) {
      for (const frame of withheld.get(store) ?? []) await store.receive(frame);
      store.reconcile();
      expect(store.backlog()).toEqual({
        waiting: false,
        invalid: false,
        incompatible: false,
        conflict: false,
      });
    }
    for (const [actor, store] of peers.entries())
      for (const [index, id] of ids.entries()) {
        const doc = restore(store, id);
        try {
          doc.getMap("references").delete(`actor-${actor}`);
          doc.getText("body").insert(doc.getText("body").length, `<${actor}:${index}>`);
          save(store, doc, id);
        } finally {
          doc.destroy();
        }
      }
    for (const targetStore of [...peers, oracle])
      for (const source of peers) await exchange(source, targetStore, true);
    for (const [actor, store] of peers.entries())
      store.write(db =>
        db.prepare("DELETE FROM targets WHERE title LIKE ?").run(`target-${actor}-%`)
      );
    for (const targetStore of [...peers, oracle])
      for (const source of peers) await exchange(source, targetStore, true);
    const truth = oracle.logicalRows();
    for (const store of peers) {
      expect(store.logicalRows()).toEqual(truth);
      expect(store.backlog()).toEqual({
        waiting: false,
        invalid: false,
        incompatible: false,
        conflict: false,
      });
      expect(store.driver.db.prepare("SELECT id FROM targets").all()).toEqual([]);
      for (const [index, id] of ids.entries()) {
        const doc = restore(store, id);
        try {
          expect(doc.getMap("references").size).toBe(0);
          const text = doc.getText("body").toString();
          for (let actor = 0; actor < 3; actor++)
            for (const marker of [`[${actor}:${index}]`, `<${actor}:${index}>`])
              expect(text.split(marker).length - 1).toBe(1);
        } finally {
          doc.destroy();
        }
      }
      expect(store.driver.db.pragma("foreign_key_check")).toEqual([]);
      expect(store.driver.db.pragma("integrity_check", { simple: true })).toBe("ok");
    }
    peers[0].close();
    const reopened = await peer(undefined, "actor-0", join(directory, "peer-0.db"));
    expect(reopened.logicalRows()).toEqual(truth);
    writeFileSync(
      join(directory, "summary.json"),
      JSON.stringify(
        {
          documents: ids.length,
          logicalDevices: 4,
          createdTargets: 96,
          bodyWrites: 192,
          rollbacks,
          duplicates,
          delayed,
          fullReplayOracle: true,
          reopen: true,
          status: "passed",
          fullObjectiveComplete: false,
        },
        null,
        2
      )
    );
  },
  120000
);

it.each(["native", "wasm"] as const)(
  "本机端点顺序反转时无向边仍唯一，忽略集合引用重映射并保留并发添加（%s）",
  async backend => {
    const wasm = await WasmReplicaRuntime.create();
    const make = async (actor: string, checkpoint?: ReplicaCheckpoint) => {
      const driver =
        backend === "wasm" ? wasm.open() : new ReplicaDriver({ nativeBinding: binding });
      driver.db
        .exec(`CREATE TABLE contents(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT NOT NULL);
      CREATE TABLE content_links(content_id INTEGER NOT NULL,target_content_id INTEGER NOT NULL,create_time INTEGER NOT NULL,PRIMARY KEY(content_id,target_content_id));
      CREATE TABLE selections(id TEXT PRIMARY KEY NOT NULL,members TEXT NOT NULL);`);
      const store = await ReplicaStore.open(
        driver,
        { ...namespace, actor },
        {
          contents: {},
          content_links: contentLinkReplicationPolicy,
          selections: {
            codecs: { members: "set@1" },
            jsonReferences: {
              members: [
                {
                  path: ["*"],
                  keyPrefix: true,
                  targetTable: "contents",
                  variants: { card: "contents" },
                  required: false,
                },
              ],
            },
          },
        },
        checkpoint,
        undefined,
        standardReplicaCodecs
      );
      stores.push(store);
      store.reconcile();
      return store;
    };
    const left = await make("edge-left"),
      right = await make("edge-right", left.checkpoint());
    left.write(db => db.prepare("INSERT INTO contents VALUES(20,'A')").run());
    await exchange(left, right);
    left.write(db => db.prepare("INSERT INTO contents VALUES(10,'B')").run());
    await exchange(left, right);
    const id = (store: ReplicaStore, title: string) =>
      Number(store.driver.db.prepare("SELECT id FROM contents WHERE title=?").pluck().get(title));
    expect(id(left, "A") > id(left, "B")).toBe(true);
    expect(id(right, "A") < id(right, "B")).toBe(true);
    left.write(db => db.prepare("INSERT INTO selections VALUES('board','[]')").run());
    await exchange(left, right);
    for (const [store, title] of [
      [left, "A"],
      [right, "B"],
    ] as const)
      store.write(db => {
        const a = id(store, "A"),
          b = id(store, "B");
        db.prepare("INSERT INTO content_links VALUES(?,?,1)").run(Math.min(a, b), Math.max(a, b));
        db.prepare("UPDATE selections SET members=? WHERE id='board'").run(
          JSON.stringify([`card:${id(store, title)}`])
        );
      });
    await exchange(left, right, true);
    await exchange(right, left, true);
    for (const store of [left, right]) {
      expect(store.driver.db.prepare("SELECT count(*) FROM content_links").pluck().get()).toBe(1n);
      const raw = store.driver.db.prepare("SELECT members FROM selections").pluck().get();
      expect(JSON.parse(String(raw)).sort()).toEqual(
        [`card:${id(store, "A")}`, `card:${id(store, "B")}`].sort()
      );
      expect(store.backlog()).toEqual({
        waiting: false,
        conflict: false,
        invalid: false,
        incompatible: false,
      });
    }
    const frames = left.frames();
    expect(() =>
      left.write(db => db.prepare("INSERT INTO content_links VALUES(10,10,2)").run())
    ).toThrow("无向端点不能指向自身");
    expect(() =>
      left.write(db => db.prepare("UPDATE selections SET members='[\"unknown:10\"]'").run())
    ).toThrow("实体键类型未声明");
    expect(left.frames()).toEqual(frames);
    right.write(db =>
      db
        .prepare("DELETE FROM content_links WHERE content_id=? AND target_content_id=?")
        .run(id(right, "A"), id(right, "B"))
    );
    await exchange(right, left);
    expect(left.driver.db.prepare("SELECT count(*) FROM content_links").pluck().get()).toBe(0n);
  }
);

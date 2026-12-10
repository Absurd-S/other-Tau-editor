import { standardReplicaCodecs } from "@tau/collaboration/replication";
import {
  observeReplicaHistoryGc,
  planReplicaHistoryGc,
  replicaHistoryPayloadDependencies,
  type ReplicaHistoryGcObservation,
} from "@tau/database-replication/main/history-gc";
import { ReplicaStore } from "@tau/database-replication/store";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { canonicalJson } from "@tau/db-schema/replication";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import * as Y from "yjs";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import {
  historyGcSql,
  historyGcPeers as peers,
  historyGcPolicies as policies,
} from "./history-gc-fixture";

for (const backend of ["node", "wasm"] as const)
  it(`${backend}退役历史试算保留活跃分支祖先、撤销前态与另一端私有版本，缺水位或原件不出候选`, async () => {
    const directory = resolve("../../output/replica-business/history-gc", randomUUID());
    mkdirSync(directory, { recursive: true });
    const runtime = backend === "wasm" ? await WasmReplicaRuntime.create() : undefined;
    const drivers = [
      new ReplicaDriver({}, join(directory, "source.db")),
      runtime ? runtime.open() : new ReplicaDriver({}, join(directory, "peer.db")),
    ];
    for (const driver of drivers)
      driver.db.exec(
        historyGcSql +
          "CREATE TABLE declared_holders(id TEXT PRIMARY KEY NOT NULL,version_id TEXT REFERENCES content_history_versions(id))"
      );
    const declarations = { ...policies, declared_holders: { identity: "natural" as const } };
    const id = (key: string) => canonicalJson(["document", key]);
    const doc = new Y.Doc({ gc: false });
    for (const [key, previous, checkpoint, retired = 0] of [
      ["a0", null, 1],
      ["a1", "a0", 0],
      ["a2", "a1", 1],
      ["a3", "a2", 0],
      ["b0", null, 1],
      ["b1", "b0", 0],
      ["d0", null, 1],
      ["d1", "d0", 0],
      ["d2", "d1", 0, 1],
    ] as const) {
      doc.getText("text").insert(0, key);
      drivers[0]!.db
        .prepare("INSERT INTO content_history_versions VALUES(?,?,?,?,?,NULL,?,?,?,'raw',?)")
        .run(
          id(key),
          "document",
          key,
          Number(key.slice(1)),
          previous && id(previous),
          checkpoint,
          canonicalJson({ kind: previous ? "edit" : "baseline", time: 1, sealed: true }),
          Y.encodeStateAsUpdate(doc),
          retired
        );
    }
    doc.destroy();
    drivers[0]!.db
      .prepare("UPDATE content_history_versions SET target_id=? WHERE id=?")
      .run(id("a1"), id("b1"));
    const stores: ReplicaStore[] = [];
    try {
      stores.push(
        await ReplicaStore.open(
          drivers[0]!,
          { source: "history-gc", epoch: "epoch", actor: "a" },
          declarations,
          undefined,
          undefined,
          standardReplicaCodecs,
          { protocolEpoch: 1 }
        )
      );
      stores.push(
        await ReplicaStore.open(
          drivers[1]!,
          { source: "history-gc", epoch: "epoch", actor: "b" },
          declarations,
          stores[0]!.checkpoint(),
          undefined,
          standardReplicaCodecs,
          { protocolEpoch: 1 }
        )
      );
      stores[0]!.write(db => {
        for (const key of ["a0", "a1", "a2", "b0", "b1", "d0", "d1"])
          db.prepare("INSERT INTO content_history_retirements VALUES(?,'document',?)").run(
            id(key),
            key
          );
      });
      for (const frame of stores[0]!.frames())
        expect(await stores[1]!.receive(frame)).toBe("known");
      stores[1]!.reconcile();
      const observe = (held: readonly string[] = [], complete = true) =>
        stores.map((store, index) =>
          observeReplicaHistoryGc(store, 52, { complete, versions: index === 1 ? held : [] })
        );
      const before = drivers.map(driver => driver.db.serialize());
      const observations = observe();
      const plan = planReplicaHistoryGc({
        scope: observations[0]!.scope,
        peers: peers(observations),
        observations,
      });
      writeFileSync(
        join(directory, "readiness.json"),
        canonicalJson({ observations, peers: peers(observations), plan })
      );
      expect(plan.blockers).toEqual([]);
      expect(plan.candidates.map(item => item.id)).toEqual(["a0", "a1", "b0", "b1"].map(id));
      const held = observe([id("b1")]);
      expect(
        planReplicaHistoryGc({
          scope: held[0]!.scope,
          peers: peers(held),
          observations: held,
        }).candidates.map(item => item.id)
      ).toEqual([]);
      const beforeCheckpoint = observe([id("a2")]);
      expect(
        planReplicaHistoryGc({
          scope: beforeCheckpoint[0]!.scope,
          peers: peers(beforeCheckpoint),
          observations: beforeCheckpoint,
        }).candidates.map(item => item.id)
      ).toEqual(["b0", "b1"].map(id));
      const incomplete = observe([], false);
      expect(
        planReplicaHistoryGc({
          scope: plan.scope,
          peers: peers(incomplete),
          observations: incomplete,
        })
      ).toMatchObject({ complete: false, candidates: [] });
      const currentPeers = peers(observations);
      const stale = {
        ...currentPeers,
        devices: currentPeers.devices.map((device, index) =>
          index === 1 ? { ...device, watermark: { ...device.watermark!, applied: {} } } : device
        ),
      };
      expect(planReplicaHistoryGc({ scope: plan.scope, peers: stale, observations })).toMatchObject(
        { complete: false, candidates: [] }
      );
      expect(
        planReplicaHistoryGc({
          scope: plan.scope,
          peers: peers(observations),
          observations: observations.slice(0, 1),
        })
      ).toMatchObject({ complete: false, candidates: [] });
      expect(drivers.map(driver => driver.db.serialize())).toEqual(before);
      stores[0]!.write(db =>
        db.prepare("INSERT INTO declared_holders VALUES('external',?)").run(id("a1"))
      );
      for (const frame of stores[0]!.frames())
        expect(await stores[1]!.receive(frame)).toBe("known");
      stores[1]!.reconcile();
      const external = observe();
      const externalPlan = planReplicaHistoryGc({
        scope: plan.scope,
        peers: peers(external),
        observations: external,
      });
      expect(external.every(item => item.roots.includes(id("a1")))).toBe(true);
      expect(externalPlan.candidates.map(item => item.id)).toEqual(["b0", "b1"].map(id));
      writeFileSync(join(directory, "public-reference.db"), drivers[0]!.db.serialize());
      writeFileSync(
        join(directory, "public-reference.json"),
        canonicalJson({ backend, observations: external, plan: externalPlan })
      );
      drivers[1]!.db
        .prepare("UPDATE content_history_versions SET state=NULL,retired=1 WHERE id=?")
        .run(id("a2"));
      const missing = observe();
      expect(
        planReplicaHistoryGc({ scope: plan.scope, peers: peers(missing), observations: missing })
      ).toMatchObject({ complete: false, candidates: [] });
      drivers[1]!.db
        .prepare("UPDATE content_history_versions SET state=x'FF' WHERE id=?")
        .run(id("a0"));
      const damaged = observe();
      expect(damaged[1]!.blockers).toContain("invalid-material");
      expect(
        planReplicaHistoryGc({ scope: plan.scope, peers: peers(damaged), observations: damaged })
      ).toMatchObject({ complete: false, candidates: [] });
      expect(
        drivers[1]!.db
          .prepare("SELECT hex(state) FROM content_history_versions WHERE id=?")
          .pluck()
          .get(id("a0"))
      ).toBe("FF");
      writeFileSync(join(directory, "plan.json"), canonicalJson({ backend, plan, observations }));
      for (let index = 0; index < drivers.length; index++)
        writeFileSync(join(directory, `final-${index}.db`), drivers[index]!.db.serialize());
      console.info("[history-gc-trial]", directory);
    } finally {
      for (const store of stores) store.close();
    }
  });

it("间接撤销目标及其差异前态在检查点之外仍可恢复", () => {
  const rows = new Map<string, ReplicaHistoryGcObservation["versions"][number]>();
  for (const [id, previous, target, checkpoint] of [
    ["base", null, null, true],
    ["target", "base", null, true],
    ["undo", "base", "target", true],
    ["head", "undo", null, false],
  ] as const)
    rows.set(id, {
      id,
      previous,
      target,
      checkpoint,
      document: "d",
      marked: id !== "head",
      retired: false,
      metadata: "{}",
      physicalBytes: 1,
      payload: "present",
    });
  expect(replicaHistoryPayloadDependencies(rows, []).needed).toEqual(new Set(rows.keys()));
  rows.set("target", { ...rows.get("target")!, payload: null });
  expect(replicaHistoryPayloadDependencies(rows, []).blockers.has("required-payload-missing")).toBe(
    true
  );
  rows.set("target", { ...rows.get("target")!, target: "undo" });
  expect(replicaHistoryPayloadDependencies(rows, []).blockers.has("invalid-history-chain")).toBe(
    true
  );
});

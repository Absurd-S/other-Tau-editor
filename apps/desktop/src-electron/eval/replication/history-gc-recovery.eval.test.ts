// @vitest-environment node
import { standardReplicaCodecs } from "@tau/collaboration/replication";
import {
  decodeReplicaFactGcMark,
  encodeReplicaFactGcMark,
} from "@tau/database-replication/fact-gc-mark";
import {
  observeReplicaHistoryGc,
  planReplicaHistoryGc,
  restoreReplicaHistoryGcAncestors,
} from "@tau/database-replication/main/history-gc";
import { replicaHistoryGcOriginals } from "@tau/database-replication/main/history-gc-exchange";
import {
  inspectReplicaHistoryGc,
  prepareReplicaHistoryGcMark,
  transitionReplicaHistoryGc,
} from "@tau/database-replication/main/history-gc-participant";
import { historyReplicaProjection } from "@tau/database-replication/main/history-projection";
import {
  replicaLocalCollectionGcPlans,
  replicaLocalResourceGcPlans,
} from "@tau/database-replication/resource-gc-fence";
import { ReplicaStore } from "@tau/database-replication/store";
import { bytesHash, libraryObjectRoot } from "@tau/database-replication/transport";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { canonicalJson } from "@tau/db-schema/replication";
import readHistory from "@tau/db-schema/src/history-archive/read.sql?raw";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import * as Y from "yjs";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import {
  historyGcPeers,
  historyGcPolicies,
  historyGcSql,
  seedHistoryGc,
} from "./history-gc-fixture";

for (const backend of ["node", "wasm"] as const)
  it(`${backend}迟到历史分支从原件恢复被清空祖先，坏见证与COMMIT失败保留原队列，重复收件和重开仍能回放`, async () => {
    const directory = resolve("../../output/replica-business/history-gc-recovery", randomUUID());
    mkdirSync(directory, { recursive: true });
    const runtime = backend === "wasm" ? await WasmReplicaRuntime.create() : undefined;
    const drivers = [new ReplicaDriver(), runtime ? runtime.open() : new ReplicaDriver()];
    const rules = {
      ...historyGcPolicies,
      guard_parent: { scope: "local" as const },
      guard_child: { scope: "local" as const },
    };
    for (const driver of drivers)
      driver.db.exec(
        historyGcSql +
          "CREATE TABLE guard_parent(id INTEGER PRIMARY KEY);CREATE TABLE guard_child(id INTEGER REFERENCES guard_parent(id) DEFERRABLE INITIALLY DEFERRED)"
      );
    const source = drivers[0]!,
      peer = drivers[1]!;
    const id = (key: string) => canonicalJson(["document", key]);
    const states = seedHistoryGc(source.db);
    const late = new Y.Doc({ gc: false });
    Y.applyUpdate(late, states[0]!);
    Y.applyUpdate(late, states[1]!);
    const vector = Y.encodeStateVector(late);
    late.getText("text").insert(late.getText("text").length, "迟到分支");
    const lateState = Y.encodeStateAsUpdate(late, vector),
      expected = late.getText("text").toString();
    late.destroy();
    const options = { protocolEpoch: 1, projector: historyReplicaProjection };
    const stores: ReplicaStore[] = [];
    const configuration = { source: "history-gc-recovery", epoch: "epoch", actor: "a" };
    const local = { complete: true, versions: [] as string[] };
    try {
      stores.push(
        await ReplicaStore.open(
          source,
          configuration,
          rules,
          undefined,
          undefined,
          standardReplicaCodecs,
          options
        )
      );
      stores.push(
        await ReplicaStore.open(
          peer,
          { ...configuration, actor: "b" },
          rules,
          stores[0]!.checkpoint(),
          undefined,
          standardReplicaCodecs,
          options
        )
      );
      stores[0]!.write(db => {
        for (const key of ["v0", "v1", "v2", "unused"])
          db.prepare("INSERT INTO content_history_retirements VALUES(?,'document',?)").run(
            id(key),
            key
          );
      });
      for (const bytes of stores[0]!.frames())
        expect(await stores[1]!.receive(bytes)).toBe("known");
      stores[1]!.reconcile();
      const observations = stores.map(store => observeReplicaHistoryGc(store, 52, local));
      const plan = planReplicaHistoryGc({
        scope: observations[0]!.scope,
        peers: historyGcPeers(observations),
        observations,
      });
      expect(plan.candidates.map(row => row.id)).toEqual([id("unused"), id("v0"), id("v1")]);
      const fullMark = prepareReplicaHistoryGcMark(
        { scope: plan.scope, peers: historyGcPeers(observations), observations },
        "history-participation-plan"
      );
      const initial = decodeReplicaFactGcMark(fullMark, {
        ...configuration,
        id: bytesHash(fullMark),
      }).mark;
      const mark = encodeReplicaFactGcMark({
          ...initial,
          entries: initial.entries.filter(entry => entry.id !== id("unused")),
        }),
        olderMark = encodeReplicaFactGcMark({
          ...initial,
          nonce: "older-history-plan",
          entries: initial.entries.filter(entry => entry.id === id("unused")),
        });
      const legacyPayload = Uint8Array.of(0, 255, 128),
        legacyHash = bytesHash(legacyPayload);
      const legacy = new TextEncoder().encode(
        canonicalJson({
          format: "tau-replica-resource-gc",
          version: 1,
          kind: "mark",
          scope: plan.scope,
          nonce: "retained-resource-plan",
          horizon: plan.horizon,
          participants: [{ actor: "a", roots: "1".repeat(64) }],
          objects: [
            {
              name: `${libraryObjectRoot(configuration.source, configuration.epoch)}resources/chunks/${legacyHash}.bin`,
              sha256: legacyHash,
              declaredBytes: legacyPayload.length,
            },
          ],
        })
      );
      const material = decodeReplicaFactGcMark(mark, { ...configuration, id: bytesHash(mark) });
      expect(encodeReplicaFactGcMark(material.mark)).toEqual(mark);
      const truncated = mark.subarray(0, mark.length - 1);
      expect(() =>
        decodeReplicaFactGcMark(truncated, { ...configuration, id: bytesHash(truncated) })
      ).toThrow("REPLICA_FACT_GC_INVALID");
      const invalidUtf8 = Uint8Array.from(mark),
        at = Buffer.from(mark).indexOf("history-payload@1");
      if (at < 0) throw new Error("事实存储类型不存在");
      invalidUtf8[at] = 255;
      expect(() =>
        decodeReplicaFactGcMark(invalidUtf8, { ...configuration, id: bytesHash(invalidUtf8) })
      ).toThrow("REPLICA_FACT_GC_INVALID");
      expect(() =>
        decodeReplicaFactGcMark(legacy, { ...configuration, id: bytesHash(legacy) })
      ).toThrow("REPLICA_FACT_GC_INVALID");
      for (const store of stores) {
        store.driver.db
          .prepare("INSERT INTO replica_resource_gc_fences VALUES(?,?)")
          .run(Buffer.from(bytesHash(legacy), "hex"), legacy);
        store.driver.db
          .prepare("INSERT INTO replica_resource_gc_releases VALUES(?,'released')")
          .run(Buffer.from(bytesHash(legacy), "hex"));
        expect(
          transitionReplicaHistoryGc(store, { action: "remember", plan: olderMark }, 52, local)
        ).toMatchObject({ applied: true });
        const olderInspection = inspectReplicaHistoryGc(store, olderMark, 52, local);
        expect(
          transitionReplicaHistoryGc(
            store,
            {
              action: "release",
              plan: olderMark,
              verified: { roots: olderInspection.roots, payloads: olderInspection.payloadsDigest },
            },
            52,
            local
          )
        ).toMatchObject({ applied: true, held: false });
        expect(transitionReplicaHistoryGc(store, { action: "hold", plan: mark }, 52)).toEqual({
          applied: false,
        });
        expect(
          transitionReplicaHistoryGc(store, { action: "remember", plan: mark }, 52, local)
        ).toMatchObject({ applied: true, phase: "observed", held: false });
        expect(
          transitionReplicaHistoryGc(store, { action: "hold", plan: mark }, 52, local)
        ).toMatchObject({ applied: true, phase: "held", held: true });
        expect(store.resourceCollectionHeld()).toBe(true);
        expect(
          [...replicaLocalResourceGcPlans(store.driver.db, store.configuration)].map(plan =>
            Buffer.from(plan.bytes)
          )
        ).toEqual([Buffer.from(legacy)]);
      }
      writeFileSync(
        join(directory, "plan.json"),
        canonicalJson({
          plan,
          backend,
          expected,
          states: states.map(state => Buffer.from(state).toString("hex")),
          lateState: Buffer.from(lateState).toString("hex"),
          mark: Buffer.from(mark).toString("hex"),
          olderMark: Buffer.from(olderMark).toString("hex"),
          legacy: Buffer.from(legacy).toString("hex"),
        })
      );
      const metadata = source.db
        .prepare("SELECT id,metadata FROM content_history_versions ORDER BY id")
        .all();

      // 复现没有跨端屏障的清空竞态，不把这次故障注入当作正式GC执行。
      stores[1]!.write(db =>
        db
          .prepare(
            "INSERT INTO content_history_versions VALUES(?,'document','late',-1,?,NULL,0,?,?,'raw',0)"
          )
          .run(
            id("late"),
            id("v1"),
            canonicalJson({ kind: "edit", time: 99, sealed: true, operationId: "late-operation" }),
            lateState
          )
      );
      stores[0]!.write(db => {
        for (const candidate of plan.candidates)
          db.prepare(
            "UPDATE content_history_versions SET state=NULL,payload_codec='raw',retired=1 WHERE id=?"
          ).run(candidate.id);
      });
      for (const bytes of stores[0]!.frames())
        expect(await stores[1]!.receive(bytes)).toBe("known");
      for (const bytes of stores[1]!.frames())
        expect(await stores[0]!.receive(bytes)).toBe("known");
      for (const store of stores) store.reconcile();
      const replay = (driver: typeof source) => {
        const sequence = driver.db
          .prepare("SELECT sequence FROM content_history_versions WHERE version_key='late'")
          .pluck()
          .get();
        const rows = driver.db
          .prepare(readHistory.replaceAll("?1", "@document").replaceAll("?2", "@sequence"))
          .all({ document: "document", sequence }) as {
          state: Uint8Array | null;
        }[];
        const result = new Y.Doc({ gc: false });
        try {
          for (const row of rows) {
            if (!row.state) throw new Error("required-history-payload-missing");
            Y.applyUpdate(result, row.state);
          }
          if (result.store.pendingStructs || result.store.pendingDs)
            throw new Error("unresolved-history-dependency");
          return result.getText("text").toString();
        } finally {
          result.destroy();
        }
      };
      for (let at = 0; at < stores.length; at++) {
        const store = stores[at]!,
          driver = drivers[at]!;
        expect(() => replay(driver)).toThrow("required-history-payload-missing");
        writeFileSync(join(directory, `missing-${at}.db`), driver.db.serialize());
        const before = driver.db.serialize();
        const blocked = inspectReplicaHistoryGc(store, mark, 52, local);
        expect(blocked.protected).toBe(false);
        expect(blocked.needed).toEqual([id("v0"), id("v1")]);
        expect(
          transitionReplicaHistoryGc(
            store,
            {
              action: "release",
              plan: mark,
              verified: { roots: blocked.roots, payloads: blocked.payloadsDigest },
            },
            52,
            local
          )
        ).toEqual({ applied: false });
        expect(restoreReplicaHistoryGcAncestors(store, 52, [], local)).toEqual({
          restored: [],
          pending: [id("v0"), id("v1")],
        });
        expect(
          restoreReplicaHistoryGcAncestors(
            store,
            52,
            plan.candidates.filter(candidate => candidate.id === id("v0")),
            local
          )
        ).toEqual({ restored: [], pending: [id("v1")] });
        expect(() =>
          restoreReplicaHistoryGcAncestors(
            store,
            52,
            plan.candidates.map(candidate =>
              candidate.id === id("v0")
                ? {
                    ...candidate,
                    original: plan.candidates.find(item => item.id === id("unused"))!.original,
                  }
                : candidate
            ),
            local
          )
        ).toThrow("REPLICA_HISTORY_GC_INVALID");
        expect(() =>
          restoreReplicaHistoryGcAncestors(
            store,
            52,
            plan.candidates.map(candidate => ({
              ...candidate,
              original: { ...candidate.original, sha256: "0".repeat(64) },
            })),
            local
          )
        ).toThrow("REPLICA_FIELD_ORIGINAL_INVALID");
        expect(driver.db.serialize()).toEqual(before);
        driver.db.exec(
          "CREATE TRIGGER fail_history_hydration AFTER UPDATE OF state ON content_history_versions WHEN old.state IS NULL AND new.state IS NOT NULL BEGIN INSERT INTO guard_child VALUES(404);END"
        );
        const failed = driver.db.serialize();
        expect(() => restoreReplicaHistoryGcAncestors(store, 52, plan.candidates, local)).toThrow(
          /FOREIGN KEY|787/i
        );
        expect(driver.db.serialize()).toEqual(failed);
        writeFileSync(join(directory, `failed-${at}.db`), driver.db.serialize());
        driver.db.exec("DROP TRIGGER fail_history_hydration");
        expect(restoreReplicaHistoryGcAncestors(store, 52, plan.candidates, local)).toEqual({
          restored: [id("v0"), id("v1")],
          pending: [],
        });
        expect(replay(driver)).toBe(expected);
        expect(
          driver.db
            .prepare("SELECT state FROM content_history_versions WHERE version_key='unused'")
            .pluck()
            .get()
        ).toBeNull();
        expect(
          driver.db
            .prepare(
              "SELECT id,metadata FROM content_history_versions WHERE version_key<>'late' ORDER BY id"
            )
            .all()
        ).toEqual(metadata);
        expect(restoreReplicaHistoryGcAncestors(store, 52, plan.candidates, local)).toEqual({
          restored: [],
          pending: [],
        });
        const completeState = driver.db.serialize();
        expect(
          restoreReplicaHistoryGcAncestors(
            store,
            52,
            plan.candidates.filter(candidate => candidate.id !== id("unused")),
            { complete: false, versions: [] }
          )
        ).toEqual({ restored: [], pending: [id("unused")] });
        expect(driver.db.serialize()).toEqual(completeState);
        const protectedState = inspectReplicaHistoryGc(store, mark, 52, local);
        expect(protectedState.protected).toBe(true);
        expect(
          transitionReplicaHistoryGc(
            store,
            {
              action: "release",
              plan: mark,
              verified: { roots: blocked.roots, payloads: blocked.payloadsDigest },
            },
            52,
            local
          )
        ).toEqual({ applied: false });
        expect(
          transitionReplicaHistoryGc(
            store,
            {
              action: "release",
              plan: mark,
              verified: { roots: protectedState.roots, payloads: protectedState.payloadsDigest },
            },
            52,
            local
          )
        ).toMatchObject({ applied: true, phase: "released", held: false });
      }
      for (let round = 0; round < 2; round++) {
        for (const bytes of stores[0]!.frames())
          expect(await stores[1]!.receive(bytes)).toBe("known");
        for (const bytes of stores[1]!.frames())
          expect(await stores[0]!.receive(bytes)).toBe("known");
        for (const store of stores) store.reconcile();
      }
      for (let at = 0; at < stores.length; at++) {
        stores[at]!.close({ keepDatabase: true });
        stores[at] = await ReplicaStore.open(
          drivers[at]!,
          { ...configuration, actor: at ? "b" : "a" },
          rules,
          undefined,
          undefined,
          standardReplicaCodecs,
          { ...options, initialization: "resume" }
        );
        expect(replay(drivers[at]!)).toBe(expected);
        expect(stores[at]!.resourceCollectionHeld()).toBe(false);
        expect(
          [...replicaLocalCollectionGcPlans(drivers[at]!.db, stores[at]!.configuration)]
            .map(plan => plan.kind)
            .sort()
        ).toEqual(["fact", "fact", "resource"]);
        expect(restoreReplicaHistoryGcAncestors(stores[at]!, 52, plan.candidates, local)).toEqual({
          restored: [],
          pending: [],
        });
        writeFileSync(join(directory, `final-${at}.db`), drivers[at]!.db.serialize());
        // 不完整私有持有证明要求保守补回所有已回收载荷，包括更早批次。
        expect(
          restoreReplicaHistoryGcAncestors(
            stores[at]!,
            52,
            replicaHistoryGcOriginals(stores[at]!, mark),
            { complete: false, versions: [] }
          )
        ).toEqual({ restored: [id("unused")], pending: [] });
        expect(
          drivers[at]!.db.prepare(
            "SELECT state FROM content_history_versions WHERE version_key='unused'"
          )
            .pluck()
            .get()
        ).toEqual(Buffer.from(states[0]!));
        writeFileSync(join(directory, `conservative-${at}.db`), drivers[at]!.db.serialize());
        drivers[at]!.db.prepare(
          "UPDATE replica_resource_gc_fences SET plan=x'FF' WHERE plan_hash=?"
        ).run(Buffer.from(bytesHash(mark), "hex"));
        expect(() => stores[at]!.resourceCollectionHeld()).toThrow();
        expect(
          drivers[at]!.db.prepare(
            "SELECT hex(plan) FROM replica_resource_gc_fences WHERE plan_hash=?"
          )
            .pluck()
            .get(Buffer.from(bytesHash(mark), "hex"))
        ).toBe("FF");
        writeFileSync(join(directory, `corrupt-${at}.db`), drivers[at]!.db.serialize());
      }
      console.info("[history-gc-recovery]", directory);
    } finally {
      for (const store of stores) store.close();
    }
  });

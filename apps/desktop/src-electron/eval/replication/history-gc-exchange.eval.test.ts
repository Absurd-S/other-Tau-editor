import { expect, it } from "vitest";
import * as Y from "yjs";
import { mkdirSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { canonicalJson } from "@tau/db-schema/replication";
import { standardReplicaCodecs } from "@tau/collaboration/replication";
import { ReplicaStore } from "@tau/database-replication/store";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import {
  AutomaticReplicaSync,
  bytesHash,
  libraryObjectRoot,
  type ReplicaObjectProvider,
} from "@tau/database-replication/transport";
import { historyReplicaProjection } from "@tau/database-replication/main/history-projection";
import { observeReplicaHistoryGc } from "@tau/database-replication/main/history-gc";
import {
  prepareReplicaHistoryGcMark,
  inspectReplicaHistoryGc,
  transitionReplicaHistoryGc,
} from "@tau/database-replication/main/history-gc-participant";
import {
  executeReplicaHistoryGc,
  acceptReplicaHistoryGc,
  admitReplicaHistoryGcPublication,
} from "@tau/database-replication/main/history-gc-exchange";
import {
  factGcControlMaterial,
  publishReplicaFactGcControl,
  type ReplicaFactGcAuthorization,
} from "@tau/database-replication/fact-gc-control";
import { historyGcSql, historyGcPolicies, seedHistoryGc } from "./history-gc-fixture";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import {
  LoopbackReplicaProvider,
  startLocalReplicaRelay,
} from "../../main/modules/database-replication/local-relay";

for (const backend of ["node", "wasm"] as const)
  it(`${backend}核准回收事实不夹带用户输入，失败回滚、丢确认重试与迟到分支在效果公开前水合`, async () => {
    const directory = resolve("../../output/replica-business/history-gc-exchange", randomUUID());
    mkdirSync(directory, { recursive: true });
    const runtime = backend === "wasm" ? await WasmReplicaRuntime.create() : undefined;
    const drivers = [
      runtime ? runtime.open() : new ReplicaDriver(),
      runtime ? runtime.open() : new ReplicaDriver(),
    ];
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
    const states = seedHistoryGc(drivers[0]!.db),
      id = (key: string) => canonicalJson(["document", key]);
    const configuration = { source: "history-gc-exchange", epoch: "epoch", actor: "a" };
    let ready = true;
    const options = {
      protocolEpoch: 2,
      projector: historyReplicaProjection,
      admitMaintenancePublication: admitReplicaHistoryGcPublication,
      publicationPolicy: () => ({ scopes: () => ["history"], ready: () => ready }),
    };
    const stores: ReplicaStore[] = [];
    const relay = await startLocalReplicaRelay({ database: join(directory, "relay.db") }),
      actual = new LoopbackReplicaProvider(relay.url, relay.token);
    const puts = new Map<string, number>();
    let lose = "";
    const provider: ReplicaObjectProvider = {
      get: actual.get.bind(actual),
      list: actual.list.bind(actual),
      async putImmutable(name, bytes) {
        puts.set(name, (puts.get(name) ?? 0) + 1);
        await actual.putImmutable(name, bytes);
        if (lose === name) {
          lose = "";
          throw new Error("gc-upload-ack-lost");
        }
      },
    };
    let sync: AutomaticReplicaSync | undefined;
    const local = { complete: true, versions: [] as string[] };
    try {
      stores.push(
        await ReplicaStore.open(
          drivers[0]!,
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
          drivers[1]!,
          { ...configuration, actor: "b" },
          rules,
          stores[0]!.checkpoint(),
          undefined,
          standardReplicaCodecs,
          options
        )
      );
      const a = stores[0]!,
        b = stores[1]!,
        source = drivers[0]!,
        peer = drivers[1]!;
      a.write(db => {
        for (const key of ["unused", "v0", "v1", "v2"])
          db.prepare("INSERT INTO content_history_retirements VALUES(?,'document',?)").run(
            id(key),
            key
          );
      });
      for (const frame of a.frames()) expect(await b.receive(frame)).toBe("known");
      b.reconcile();
      const settle = () => {
        const packets = stores.map(store =>
          store.preparePeerWatermark({
            schemaRevision: 52,
            publishedSequence: store.peerPosition().localSequence,
            now: 1,
          })
        );
        for (const store of stores) for (const packet of packets) store.receivePeer(packet);
      };
      settle();
      sync = new AutomaticReplicaSync(a, provider, 52, 60000);
      await sync.start();
      const observations = stores.map(store => observeReplicaHistoryGc(store, 52, local));
      const plan = prepareReplicaHistoryGcMark(
        { scope: observations[0]!.scope, peers: a.peerView(), observations },
        "admitted-history-plan"
      );
      for (const store of stores)
        expect(
          transitionReplicaHistoryGc(store, { action: "hold", plan }, 52, local)
        ).toMatchObject({ applied: true, held: true });
      const held = stores.map(store => {
        const inspection = inspectReplicaHistoryGc(store, plan, 52, local);
        return factGcControlMaterial({
          format: "tau-replica-fact-gc",
          version: 1,
          kind: "reply",
          phase: "held",
          subject: bytesHash(plan),
          actor: store.configuration.actor,
          roots: inspection.roots,
          ready: inspection.ready,
          position: inspection.position,
        });
      });
      const quarantine = factGcControlMaterial({
        format: "tau-replica-fact-gc",
        version: 1,
        kind: "quarantine",
        subject: bytesHash(plan),
        issuer: "a",
        held: held.map(receipt => ({
          actor: receipt.value.kind === "reply" ? receipt.value.actor : "",
          receipt: receipt.id,
        })),
      });
      const confirmed = stores.map(store => {
        const inspection = inspectReplicaHistoryGc(store, plan, 52, local);
        return factGcControlMaterial({
          format: "tau-replica-fact-gc",
          version: 1,
          kind: "reply",
          phase: "confirm",
          subject: quarantine.id,
          actor: store.configuration.actor,
          roots: inspection.roots,
          ready: inspection.ready,
          position: inspection.position,
        });
      });
      for (const record of [...held, quarantine, ...confirmed])
        await publishReplicaFactGcControl(provider, configuration, record.value, () => undefined);
      const authorization: ReplicaFactGcAuthorization = {
        plan,
        quarantine: quarantine.bytes,
        held: held.map(record => record.bytes),
        confirmed: confirmed.map(record => record.bytes),
      };
      const before = source.db.serialize();
      expect(() =>
        executeReplicaHistoryGc(
          a,
          { ...authorization, confirmed: authorization.confirmed.slice(0, 1) },
          a.peerView(),
          52,
          local
        )
      ).toThrow();
      expect(source.db.serialize()).toEqual(before);
      ready = false;
      expect(() => executeReplicaHistoryGc(a, authorization, a.peerView(), 52, local)).toThrow(
        "REPLICA_HISTORY_GC_PUBLICATION_BLOCKED"
      );
      expect(source.db.serialize()).toEqual(before);
      ready = true;
      source.db.exec(
        "CREATE TRIGGER gc_commit_failed AFTER UPDATE OF state ON content_history_versions WHEN new.state IS NULL BEGIN INSERT INTO guard_child VALUES(404);END"
      );
      const failed = source.db.serialize();
      expect(() => executeReplicaHistoryGc(a, authorization, a.peerView(), 52, local)).toThrow(
        /FOREIGN KEY|787/i
      );
      expect(source.db.serialize()).toEqual(failed);
      writeFileSync(join(directory, "failed.db"), source.db.serialize());
      source.db.exec(
        "DROP TRIGGER gc_commit_failed;CREATE TRIGGER gc_changed_header AFTER UPDATE OF state ON content_history_versions WHEN new.state IS NULL BEGIN UPDATE content_history_versions SET metadata=json_set(metadata,'$.operationId','unexpected-header-change') WHERE id=new.id;END"
      );
      const changedHeader = source.db.serialize();
      expect(() => executeReplicaHistoryGc(a, authorization, a.peerView(), 52, local)).toThrow(
        "REPLICA_HISTORY_GC_ADMISSION"
      );
      expect(source.db.serialize()).toEqual(changedHeader);
      source.db.exec("DROP TRIGGER gc_changed_header");
      const committed = executeReplicaHistoryGc(a, authorization, a.peerView(), 52, local);
      expect(committed.event).toBe("a#2");
      const after = source.db.serialize();
      expect(executeReplicaHistoryGc(a, authorization, a.peerView(), 52, local).frame).toEqual(
        committed.frame
      );
      expect(source.db.serialize()).toEqual(after);
      const name = `${libraryObjectRoot(configuration.source, configuration.epoch)}data/epoch-2/events/${bytesHash(committed.frame)}.bin`;
      await expect(
        sync.maintain(context => context.publishAdmitted!(committed.frame))
      ).rejects.toThrow("REPLICA_HISTORY_GC_ADMISSION");
      lose = name;
      await expect(
        sync.maintain(context => context.publishAdmitted!(committed.publication))
      ).rejects.toThrow("gc-upload-ack-lost");
      await sync.maintain(context => context.publishAdmitted!(committed.publication));
      expect(puts.get(name)).toBe(1);
      expect(await actual.get(name)).toEqual(committed.frame);
      const late = new Y.Doc({ gc: false });
      Y.applyUpdate(late, states[0]!);
      Y.applyUpdate(late, states[1]!);
      const vector = Y.encodeStateVector(late);
      late.getText("text").insert(late.getText("text").length, "迟到分支");
      const expected = late.getText("text").toString(),
        lateState = Y.encodeStateAsUpdate(late, vector);
      late.destroy();
      b.write(db =>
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
      const seen: boolean[] = [];
      const stop = b.onCommitted(() =>
        seen.push(
          Number(
            peer.db
              .prepare(
                "SELECT count(*) FROM content_history_versions WHERE version_key IN('v0','v1') AND state IS NULL"
              )
              .pluck()
              .get()
          ) === 0
        )
      );
      expect(
        (await acceptReplicaHistoryGc(b, authorization, (await actual.get(name))!, 52, local))
          .restored
      ).toEqual([id("v0"), id("v1")]);
      stop();
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.every(Boolean)).toBe(true);
      expect(
        (await acceptReplicaHistoryGc(b, authorization, committed.frame, 52, local)).restored
      ).toEqual([]);
      for (const store of stores) {
        const inspection = inspectReplicaHistoryGc(store, plan, 52, local);
        expect(
          transitionReplicaHistoryGc(
            store,
            {
              action: "release",
              plan,
              verified: { roots: inspection.roots, payloads: inspection.payloadsDigest },
            },
            52,
            local
          )
        ).toMatchObject({ applied: true, held: false });
      }
      for (const frame of b.frames()) expect(await a.receive(frame)).toBe("known");
      a.reconcile();
      settle();
      await sync.flush();
      const beforeCold = [...puts.values()].reduce((sum, count) => sum + count, 0);
      const oldContext = await sync.maintain(async context => context);
      sync.stop();
      await expect(oldContext.publishAdmitted!(committed.publication)).rejects.toThrow();
      a.close({ keepDatabase: true });
      stores[0] = await ReplicaStore.open(
        source,
        configuration,
        rules,
        undefined,
        undefined,
        standardReplicaCodecs,
        { ...options, initialization: "resume" }
      );
      sync = new AutomaticReplicaSync(stores[0]!, provider, 52, 60000);
      await sync.start();
      await sync.flush();
      expect([...puts.values()].reduce((sum, count) => sum + count, 0) - beforeCold).toBe(0);
      for (let at = 0; at < drivers.length; at++)
        writeFileSync(join(directory, `final-${at}.db`), drivers[at]!.db.serialize());
      writeFileSync(
        join(directory, "exchange.json"),
        canonicalJson({
          backend,
          expected,
          plan: Buffer.from(plan).toString("hex"),
          frame: Buffer.from(committed.frame).toString("hex"),
          states: states.map(state => Buffer.from(state).toString("hex")),
          lateState: Buffer.from(lateState).toString("hex"),
          puts: [...puts],
          admittedName: name,
          coldPuts: 0,
          seen,
        })
      );
      console.info("[history-gc-exchange]", directory);
    } finally {
      sync?.stop();
      for (const store of stores) store.close();
      await relay.close();
    }
  });

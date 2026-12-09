import { expect, it } from "vitest";
import * as Y from "yjs";
import readHistory from "@tau/db-schema/src/history-archive/read.sql?raw";
import { mkdirSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { canonicalJson } from "@tau/db-schema/replication";
import { standardReplicaCodecs } from "@tau/collaboration/replication";
import { ReplicaStore } from "@tau/database-replication/store";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { ReplicaFactGcChannel } from "@tau/database-replication/fact-gc-channel";
import {
  ReplicaHistoryGcEndpoint,
  replicaHistoryGcPorts,
} from "@tau/database-replication/main/history-gc-endpoint";
import {
  inspectReplicaHistoryGc,
  transitionReplicaHistoryGc,
} from "@tau/database-replication/main/history-gc-participant";
import {
  admitReplicaHistoryGcPublication,
  prepareReplicaHistoryGcApply,
} from "@tau/database-replication/main/history-gc-exchange";
import { replicaLocalFactGcPlans } from "@tau/database-replication/resource-gc-fence";
import { decodeReplicaFactGcMark } from "@tau/database-replication/fact-gc-mark";
import {
  factGcControlRoot,
  readReplicaFactGcControls,
} from "@tau/database-replication/fact-gc-control";
import { historyReplicaProjection } from "@tau/database-replication/main/history-projection";
import {
  AutomaticReplicaSync,
  bytesHash,
  type ReplicaObjectProvider,
} from "@tau/database-replication/transport";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import {
  LoopbackReplicaProvider,
  startLocalReplicaRelay,
} from "../../main/modules/database-replication/local-relay";
import { historyGcSql, historyGcPolicies, seedHistoryGc } from "./history-gc-fixture";

for (const backend of ["node", "wasm"] as const)
  it(`${backend}事实整理完整轮次保留私有根，隔离确认可中止，提交后丢确认不重复删除或发布`, async () => {
    const directory = resolve("../../output/replica-business/history-gc-control", randomUUID());
    mkdirSync(directory, { recursive: true });
    const runtime = backend === "wasm" ? await WasmReplicaRuntime.create() : undefined;
    const drivers = [
      runtime ? runtime.open() : new ReplicaDriver(),
      runtime ? runtime.open() : new ReplicaDriver(),
    ];
    const policies = {
      ...historyGcPolicies,
      private_roots: { scope: "local" as const },
      history_holders: { identity: "natural" as const },
      guard_parent: { scope: "local" as const },
      guard_child: { scope: "local" as const },
    };
    for (const driver of drivers)
      driver.db.exec(
        historyGcSql +
          "CREATE TABLE private_roots(id TEXT PRIMARY KEY NOT NULL,version_id TEXT NOT NULL REFERENCES content_history_versions(id));CREATE TABLE history_holders(id TEXT PRIMARY KEY NOT NULL,version_id TEXT NOT NULL REFERENCES content_history_versions(id));CREATE TABLE guard_parent(id INTEGER PRIMARY KEY);CREATE TABLE guard_child(id INTEGER REFERENCES guard_parent(id) DEFERRABLE INITIALLY DEFERRED)"
      );
    const states = seedHistoryGc(drivers[0]!.db),
      id = (key: string) => canonicalJson(["document", key]);
    const rootContributor = {
      read: () => ({ complete: true, roots: [] }),
      facts: (db: (typeof drivers)[0]["db"], handler: string) => ({
        complete: handler === "history-payload@1",
        identities: db
          .prepare("SELECT version_id FROM private_roots ORDER BY id")
          .pluck()
          .all() as string[],
      }),
    };
    const options = {
      protocolEpoch: 2,
      projector: historyReplicaProjection,
      localRoots: rootContributor,
      admitMaintenancePublication: admitReplicaHistoryGcPublication,
      prepareApply: prepareReplicaHistoryGcApply,
      publicationPolicy: () => ({ scopes: () => ["history"], ready: () => true }),
    };
    const stores: ReplicaStore[] = [],
      syncs: AutomaticReplicaSync[] = [],
      channels: ReplicaFactGcChannel[] = [];
    const relay = await startLocalReplicaRelay({ database: join(directory, "provider.db") }),
      actual = new LoopbackReplicaProvider(relay.url, relay.token);
    const puts = new Map<string, number>();
    let blockConfirmation = false,
      loseGcAck = false,
      lost = 0;
    const provider: ReplicaObjectProvider = {
      get: actual.get.bind(actual),
      list: actual.list.bind(actual),
      async putImmutable(name, bytes) {
        const value =
          name.endsWith(".json") || name.includes("/events/")
            ? JSON.parse(Buffer.from(bytes).toString("utf8"))
            : undefined;
        if (
          blockConfirmation &&
          value?.kind === "reply" &&
          value?.phase === "confirm" &&
          value?.actor === "b"
        )
          throw new Error("confirm-offline");
        puts.set(name, (puts.get(name) ?? 0) + 1);
        await actual.putImmutable(name, bytes);
        if (loseGcAck && name.includes("/events/") && (value?.event?.id ?? value?.id) === "a#2") {
          loseGcAck = false;
          lost++;
          syncs[0]!.stop();
          throw new Error("lost-gc-ack");
        }
      },
    };
    const library = { source: "history-control", epoch: "epoch" };
    try {
      stores.push(
        await ReplicaStore.open(
          drivers[0]!,
          { ...library, actor: "a" },
          policies,
          undefined,
          undefined,
          standardReplicaCodecs,
          options
        )
      );
      stores.push(
        await ReplicaStore.open(
          drivers[1]!,
          { ...library, actor: "b" },
          policies,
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
      for (const frame of stores[0]!.frames())
        expect(await stores[1]!.receive(frame)).toBe("known");
      stores[1]!.reconcile();
      const createEndpoint = (store: ReplicaStore) =>
        new ReplicaHistoryGcEndpoint(async operation => {
          const roots = store.factRoots("history-payload@1"),
            snapshot = canonicalJson(roots);
          const proof = {
            local: rootContributor,
            valid: async () =>
              store.driver.db.open &&
              canonicalJson(store.factRoots("history-payload@1")) === snapshot,
            close: async () => {},
            async transition(input: {
              action: "remember" | "hold" | "release";
              plan: Uint8Array;
              roots: string;
            }) {
              const local = { complete: roots.complete, versions: roots.identities },
                inspection = inspectReplicaHistoryGc(store, input.plan, 52, local);
              return transitionReplicaHistoryGc(
                store,
                {
                  ...input,
                  verified: { roots: input.roots, payloads: inspection.payloadsDigest },
                },
                52,
                local
              );
            },
          };
          try {
            return await operation(store, proof);
          } finally {
            await proof.close();
          }
        }, 52);
      const endpoints = stores.map(createEndpoint);
      const reopen = async (at: number) => {
        syncs[at]!.stop();
        const previous = stores[at]!,
          configuration = previous.configuration,
          image = previous.driver.db.serialize();
        previous.close();
        drivers[at] = runtime ? runtime.open(image) : new ReplicaDriver({}, Buffer.from(image));
        const store = await ReplicaStore.open(
          drivers[at]!,
          configuration,
          policies,
          undefined,
          undefined,
          standardReplicaCodecs,
          { ...options, initialization: "resume" }
        );
        stores[at] = store;
        const endpoint = createEndpoint(store);
        endpoints[at] = endpoint;
        channels[at] = new ReplicaFactGcChannel(
          provider,
          replicaHistoryGcPorts(endpoint, {
            scope: {
              ...library,
              profile: store.profile.hash,
              checkpoint: store.publicationCheckpointSource().header.id,
              protocolEpoch: 2,
              schemaRevision: 52,
            },
            actor: store.configuration.actor,
            local: () => replicaLocalFactGcPlans(store.driver.db, library),
          }),
          0
        );
        syncs[at] = new AutomaticReplicaSync(
          store,
          provider,
          52,
          60000,
          undefined,
          undefined,
          undefined,
          undefined,
          context => channels[at]!.run(context)
        );
        await syncs[at]!.start();
      };

      for (const [at, store] of stores.entries()) {
        const endpoint = endpoints[at]!,
          scope = {
            ...library,
            profile: store.profile.hash,
            checkpoint: store.publicationCheckpointSource().header.id,
            protocolEpoch: 2,
            schemaRevision: 52,
          };
        channels.push(
          new ReplicaFactGcChannel(
            provider,
            replicaHistoryGcPorts(
              endpoint,
              {
                scope,
                actor: store.configuration.actor,
                local: () => replicaLocalFactGcPlans(store.driver.db, library),
              },
              true
            ),
            0
          )
        );
        syncs.push(
          new AutomaticReplicaSync(
            store,
            provider,
            52,
            60000,
            undefined,
            undefined,
            undefined,
            undefined,
            context => channels[at]!.run(context)
          )
        );
      }
      for (const sync of syncs) await sync.start();
      for (const sync of syncs) await sync.flush();
      const run = async (at: number) => syncs[at]!.maintain(context => channels[at]!.run(context));
      const advance = async (predicate: () => boolean, max = 16) => {
        for (let step = 0; step < max && !predicate(); step++) {
          for (let at = 0; at < 2; at++) {
            try {
              await run(at);
            } catch (error) {
              if (
                !(error instanceof Error) ||
                !["confirm-offline", "lost-gc-ack"].includes(error.message)
              )
                throw error;
            }
          }
        }
        expect(predicate()).toBe(true);
      };
      expect(
        stores[0]!
          .peerView()
          .devices.filter(device => device.state === "active")
          .map(device => device.actor)
          .sort()
      ).toEqual(["a", "b"]);
      const begin = (mode: "dry-run" | "execute") =>
        syncs[0]!.maintain(context => channels[0]!.begin(context, mode));
      const before = stores.map(store => store.driver.db.serialize());
      const dry = await begin("dry-run");
      await expect(
        syncs[0]!.maintain(context => channels[0]!.execute(context, dry.id))
      ).rejects.toThrow("REPLICA_FACT_GC_INVALID");
      await advance(() =>
        channels[0]!.status.some(item => item.id === dry.id && item.phase === "dry-run")
      );
      expect(stores.map(store => store.driver.db.serialize())).toEqual(before);
      stores[1]!.driver.db.prepare("INSERT INTO private_roots VALUES('offline',?)").run(id("v1"));
      const veto = await syncs[0]!.maintain(context => channels[0]!.execute(context, dry.id));
      await advance(() =>
        channels[0]!.status.some(item => item.id === veto.id && item.phase === "aborted")
      );
      expect(stores.every(store => !store.resourceCollectionHeld())).toBe(true);
      expect(
        stores[0]!.driver.db
          .prepare("SELECT count(*) FROM content_history_versions WHERE state IS NULL")
          .pluck()
          .get()
      ).toBe(0n);
      for (const [at, store] of stores.entries())
        writeFileSync(join(directory, `veto-${at}.db`), store.driver.db.serialize());
      stores[1]!.driver.db.exec("DELETE FROM private_roots");
      blockConfirmation = true;
      const cancelled = await begin("execute");
      await expect(begin("execute")).rejects.toThrow("REPLICA_FACT_GC_WAITING");
      await advance(() => stores.every(store => store.resourceCollectionHeld()));
      for (const [at, store] of stores.entries())
        writeFileSync(join(directory, `held-${at}.db`), store.driver.db.serialize());
      await run(0);
      const cancelledPlan = [...replicaLocalFactGcPlans(stores[0]!.driver.db, library)].find(
        plan =>
          decodeReplicaFactGcMark(plan.bytes, { ...library, id: plan.id }).mark.nonce ===
          cancelled.id
      )!;
      const quarantine = (
        await readReplicaFactGcControls(actual, library, cancelledPlan.id, () => {})
      ).find(record => record.value.kind === "quarantine")!;
      const damaged = Buffer.from(
        canonicalJson({
          format: "tau-replica-fact-gc",
          version: 1,
          kind: "reply",
          phase: "confirm",
          subject: quarantine.id,
          actor: "b",
          ready: true,
          roots: "0".repeat(64),
          position: stores[1]!.peerPosition(),
        })
      );
      const damagedName = `${factGcControlRoot(library)}records/${quarantine.id}/${bytesHash(damaged)}.json`;
      await actual.putImmutable(damagedName, damaged);
      writeFileSync(join(directory, "corrupt-confirmation.bin"), damaged);
      await expect(run(0)).rejects.toThrow("REPLICA_FACT_GC_INVALID");
      expect(
        stores[0]!.driver.db.prepare("SELECT count(*) FROM replica_events").pluck().get()
      ).toBe(1n);
      await syncs[0]!.maintain(context => channels[0]!.cancel(cancelled.id, context.check));
      blockConfirmation = false;
      await advance(() => stores.every(store => !store.resourceCollectionHeld()));
      expect(channels[0]!.status.find(item => item.id === cancelled.id)?.phase).toBe("aborted");
      expect(
        stores[0]!.driver.db
          .prepare("SELECT count(*) FROM content_history_versions WHERE state IS NULL")
          .pluck()
          .get()
      ).toBe(0n);
      for (const [at, store] of stores.entries())
        writeFileSync(join(directory, `cancelled-${at}.db`), store.driver.db.serialize());
      loseGcAck = true;
      const execute = await begin("execute");
      await advance(() => lost === 1);
      expect(stores.every(store => store.resourceCollectionHeld())).toBe(true);
      for (const [at, store] of stores.entries())
        writeFileSync(join(directory, `committed-${at}.db`), store.driver.db.serialize());
      await reopen(0);
      await advance(
        () =>
          channels.every(channel =>
            channel.status.some(item => item.id === execute.id && item.phase === "done")
          ) && stores.every(store => !store.resourceCollectionHeld())
      );
      for (const sync of syncs) await sync.flush();
      expect(lost).toBe(1);
      for (const store of stores) {
        expect(
          store.driver.db
            .prepare(
              "SELECT version_key FROM content_history_versions WHERE state IS NULL ORDER BY version_key"
            )
            .pluck()
            .all()
        ).toEqual(["unused", "v0", "v1"]);
        expect(
          store.driver.db.prepare("SELECT id FROM replica_events ORDER BY id").pluck().all()
        ).toEqual(["a#1", "a#2"]);
      }
      const eventPuts = [...puts].filter(([name]) => name.includes("/events/"));
      expect(eventPuts.every(([, count]) => count === 1)).toBe(true);
      expect(eventPuts).toHaveLength(2);
      for (const [at, store] of stores.entries())
        writeFileSync(join(directory, `completed-${at}.db`), store.driver.db.serialize());
      const beforeCold = [...puts.values()].reduce((sum, value) => sum + value, 0);
      for (const sync of syncs) sync.stop();
      for (let at = 0; at < 2; at++) await reopen(at);
      for (const sync of syncs) await sync.flush();
      expect([...puts.values()].reduce((sum, value) => sum + value, 0) - beforeCold).toBe(0);
      for (const [at, store] of stores.entries())
        writeFileSync(join(directory, `final-${at}.db`), store.driver.db.serialize());
      writeFileSync(
        join(directory, "result.json"),
        canonicalJson({
          backend,
          dry: dry.id,
          veto: veto.id,
          cancelled: cancelled.id,
          execute: execute.id,
          states: states.map(state => Buffer.from(state).toString("hex")),
          lost,
          puts: [...puts],
          coldPuts: 0,
          damagedName,
          status: channels.map(channel => channel.status),
        })
      );
      for (const sync of syncs) sync.stop();
      const detachedDriver = runtime ? runtime.open() : new ReplicaDriver();
      detachedDriver.db.exec(
        historyGcSql +
          "CREATE TABLE private_roots(id TEXT PRIMARY KEY NOT NULL,version_id TEXT NOT NULL REFERENCES content_history_versions(id));CREATE TABLE history_holders(id TEXT PRIMARY KEY NOT NULL,version_id TEXT NOT NULL REFERENCES content_history_versions(id));CREATE TABLE guard_parent(id INTEGER PRIMARY KEY);CREATE TABLE guard_child(id INTEGER REFERENCES guard_parent(id) DEFERRABLE INITIALLY DEFERRED)"
      );
      const detached = await ReplicaStore.open(
        detachedDriver,
        { ...library, actor: "detached" },
        policies,
        stores[0]!.checkpoint(),
        undefined,
        standardReplicaCodecs,
        options
      );
      try {
        const late = new Y.Doc({ gc: false });
        Y.applyUpdate(late, states[0]!);
        Y.applyUpdate(late, states[1]!);
        const vector = Y.encodeStateVector(late);
        late.getText("text").insert(late.getText("text").length, "解除后的迟到分支");
        const lateState = Y.encodeStateAsUpdate(late, vector),
          expected = late.getText("text").toString();
        late.destroy();
        detached.write(db =>
          db
            .prepare(
              "INSERT INTO content_history_versions VALUES(?,'document','late',-1,?,NULL,0,?,?,'raw',0)"
            )
            .run(
              id("late"),
              id("v1"),
              canonicalJson({ kind: "edit", time: 99, sealed: true, operationId: "late" }),
              lateState
            )
        );
        const frame = detached
          .frames()
          .find(bytes => JSON.parse(Buffer.from(bytes).toString()).event?.id === "detached#1");
        if (!frame) throw new Error("迟到原包不存在");
        const notifications: boolean[] = [];
        for (const [at, store] of stores.entries()) {
          const db = store.driver.db,
            beforeNotices = notifications.length;
          expect(await store.receive(frame)).toBe("known");
          const stop = store.onCommitted(() => {
            if (db.prepare("SELECT 1 FROM content_history_versions WHERE version_key='late'").get())
              notifications.push(
                Number(
                  db
                    .prepare(
                      "SELECT count(*) FROM content_history_versions WHERE version_key IN('v0','v1') AND state IS NULL"
                    )
                    .pluck()
                    .get()
                ) === 0
              );
          });
          db.exec(
            "CREATE TEMP TRIGGER fail_late_hydration AFTER UPDATE OF state ON main.content_history_versions WHEN old.state IS NULL AND new.state IS NOT NULL BEGIN INSERT INTO guard_child VALUES(404);END"
          );
          const before = db.serialize();
          expect(() => store.reconcile()).toThrow(/FOREIGN KEY|787/i);
          expect(db.serialize()).toEqual(before);
          expect(
            db.prepare("SELECT 1 FROM content_history_versions WHERE version_key='late'").get()
          ).toBeUndefined();
          expect(notifications.length).toBe(beforeNotices);
          writeFileSync(join(directory, `late-failed-${at}.db`), db.serialize());
          db.exec("DROP TRIGGER fail_late_hydration");
          store.reconcile();
          const sequence = db
              .prepare("SELECT sequence FROM content_history_versions WHERE version_key='late'")
              .pluck()
              .get(),
            history = db
              .prepare(readHistory.replaceAll("?1", "@document").replaceAll("?2", "@sequence"))
              .all({ document: "document", sequence }) as { state: Uint8Array | null }[],
            replay = new Y.Doc({ gc: false });
          try {
            for (const row of history) {
              if (!row.state) throw new Error("迟到分支祖先缺件");
              Y.applyUpdate(replay, row.state);
            }
            expect(replay.getText("text").toString()).toBe(expected);
            expect(replay.store.pendingStructs ?? replay.store.pendingDs).toBeNull();
          } finally {
            replay.destroy();
          }
          expect(
            db
              .prepare("SELECT state FROM content_history_versions WHERE version_key='unused'")
              .pluck()
              .get()
          ).toBeNull();
          stop();
          writeFileSync(join(directory, `late-final-${at}.db`), db.serialize());
        }
        detached.write(db =>
          db.prepare("INSERT INTO history_holders VALUES('retained',?)").run(id("unused"))
        );
        const retainedFrame = detached
          .frames()
          .find(bytes => JSON.parse(Buffer.from(bytes).toString()).event?.id === "detached#2");
        if (!retainedFrame) throw new Error("声明引用原包不存在");
        for (const [at, store] of stores.entries()) {
          expect(await store.receive(retainedFrame)).toBe("known");
          const db = store.driver.db,
            stop = store.onCommitted(() => {
              if (db.prepare("SELECT 1 FROM history_holders").get())
                notifications.push(
                  db
                    .prepare(
                      "SELECT state FROM content_history_versions WHERE version_key='unused'"
                    )
                    .pluck()
                    .get() instanceof Uint8Array
                );
            });
          store.reconcile();
          expect(
            db
              .prepare("SELECT state FROM content_history_versions WHERE version_key='unused'")
              .pluck()
              .get()
          ).toEqual(Buffer.from(states[0]!));
          stop();
          writeFileSync(join(directory, `retained-final-${at}.db`), db.serialize());
        }
        expect(notifications.length).toBeGreaterThan(0);
        expect(notifications.every(Boolean)).toBe(true);
        for (let round = 0; round < 2; round++) {
          for (const frame of stores[0]!.frames())
            expect(await stores[1]!.receive(frame)).toBe("known");
          for (const frame of stores[1]!.frames())
            expect(await stores[0]!.receive(frame)).toBe("known");
          for (const store of stores) store.reconcile();
        }
        for (const [at, store] of stores.entries())
          writeFileSync(join(directory, `converged-${at}.db`), store.driver.db.serialize());
        for (const bytes of stores[0]!.frames()) {
          const event = JSON.parse(Buffer.from(bytes).toString()).event;
          if (["a#1", "a#2"].includes(event?.id))
            expect(await detached.receive(bytes)).toBe("known");
        }
        const unadmitted = detachedDriver.db.serialize();
        expect(() => detached.reconcile()).toThrow("REPLICA_HISTORY_GC_ADMISSION_REQUIRED");
        expect(detachedDriver.db.serialize()).toEqual(unadmitted);
        writeFileSync(join(directory, "unadmitted.db"), unadmitted);
        writeFileSync(
          join(directory, "late.json"),
          canonicalJson({
            expected,
            lateState: Buffer.from(lateState).toString("hex"),
            frame: Buffer.from(frame).toString("hex"),
            notifications,
          })
        );
      } finally {
        detached.close();
      }
      console.info("[history-gc-control]", directory);
    } finally {
      for (const sync of syncs) sync.stop();
      for (const store of stores) store.close();
      await relay.close();
    }
  });

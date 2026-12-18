import { standardReplicaCodecs } from "@tau/collaboration/replication";
import { ReplicaFactGcChannel } from "@tau/database-replication/fact-gc-channel";
import { decodeReplicaFactGcMark } from "@tau/database-replication/fact-gc-mark";
import {
  replicaHistoryGcPorts,
  type ReplicaHistoryGcEndpoint,
} from "@tau/database-replication/main/history-gc-endpoint";
import { replicaLocalFactGcPlans } from "@tau/database-replication/resource-gc-fence";
import { ReplicaStore } from "@tau/database-replication/store";
import {
  AutomaticReplicaSync,
  bytesHash,
  type ReplicaObjectProvider,
} from "@tau/database-replication/transport";
import type { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { canonicalJson, type TablePolicy } from "@tau/db-schema/replication";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";

export async function verifyHistoryGcRetirement(input: {
  directory: string;
  runtime?: WasmReplicaRuntime;
  policies: Readonly<Record<string, TablePolicy>>;
  options: Parameters<typeof ReplicaStore.open>[6];
  source: string;
  epoch: string;
  provider: ReplicaObjectProvider;
  endpoint(store: ReplicaStore, revision: number): ReplicaHistoryGcEndpoint;
}) {
  const objects = new Map<string, Uint8Array>();
  let after: string | undefined;
  do {
    const page = await input.provider.list("tau-replica-v1/", after);
    for (const name of page.names) {
      const bytes = await input.provider.get(name);
      if (!bytes) throw new Error("original object absent");
      objects.set(name, bytes);
    }
    after = page.next;
  } while (after);
  for (const committed of [false, true]) {
    const prefix = committed ? "retired-committed" : "retired-held",
      open = (image: Uint8Array) =>
        input.runtime ? input.runtime.open(image) : new ReplicaDriver({}, Buffer.from(image)),
      stores: ReplicaStore[] = [],
      syncs: AutomaticReplicaSync[] = [],
      channels: ReplicaFactGcChannel[] = [];
    for (const at of [0, 1])
      stores.push(
        await ReplicaStore.open(
          open(readFileSync(join(input.directory, `${committed ? "committed" : "held"}-${at}.db`))),
          { source: input.source, epoch: input.epoch, actor: at ? "b" : "a" },
          input.policies,
          undefined,
          undefined,
          standardReplicaCodecs,
          { ...input.options, initialization: "resume" }
        )
      );
    const plan = [...replicaLocalFactGcPlans(stores[0]!.driver.db, stores[0]!.configuration)].find(
      plan => plan.phase === "held"
    );
    if (!plan) throw new Error("held original plan absent");
    const mark = decodeReplicaFactGcMark(plan.bytes, {
        ...stores[0]!.configuration,
        id: plan.id,
      }).mark,
      knownPeers = new Set(
        stores.flatMap(
          store =>
            store.driver.db
              .prepare("SELECT digest FROM replica_peer_records")
              .pluck()
              .all() as string[]
        )
      ),
      controls = [...objects]
        .filter(([name]) => name.includes("/facts/gc/"))
        .map(([name, bytes]) => ({
          name,
          bytes,
          value: JSON.parse(Buffer.from(bytes).toString()),
        })),
      round = controls.find(
        item => item.value.kind === "quarantine" && item.value.subject === plan.id
      );
    const selected = new Map<string, Uint8Array>();
    for (const [name, bytes] of objects) {
      if (name.includes("/facts/gc/")) {
        const value = JSON.parse(Buffer.from(bytes).toString()),
          id = bytesHash(bytes);
        if (
          (value.kind === "probe" && id === mark.nonce) ||
          (value.kind === "mark" && id === plan.id)
        )
          selected.set(name, bytes);
        if (value.kind === "quarantine" && value.subject === plan.id) selected.set(name, bytes);
        if (
          value.kind === "reply" &&
          [mark.nonce, plan.id, round && bytesHash(round.bytes)].includes(value.subject) &&
          mark.participants.some(
            member => member.actor === value.actor && member.roots === value.roots
          )
        )
          selected.set(name, bytes);
      } else if (name.includes("/events/")) {
        const value = JSON.parse(Buffer.from(bytes).toString()),
          event = value.event ?? value;
        if (event.id === "a#1" || (committed && event.id === "a#2")) selected.set(name, bytes);
      } else if (name.includes("/peers/")) {
        if (knownPeers.has(bytesHash(bytes))) selected.set(name, bytes);
      } else if (!name.includes("/schema/") || name.includes("/schema/epoch-1/52/"))
        selected.set(name, bytes);
    }
    let puts = 0;
    const eventPuts: string[] = [];
    const provider: ReplicaObjectProvider = {
      async get(name) {
        return selected.get(name)?.slice();
      },
      async putImmutable(name, bytes) {
        puts++;
        if (name.includes("/events/")) {
          const value = JSON.parse(Buffer.from(bytes).toString());
          eventPuts.push((value.event ?? value).id);
        }
        const previous = selected.get(name);
        if (previous && bytesHash(previous) !== bytesHash(bytes))
          throw new Error("immutable original changed");
        selected.set(name, bytes.slice());
      },
      async list(prefix, after) {
        return {
          names: [...selected.keys()]
            .filter(name => name.startsWith(prefix) && (!after || name > after))
            .sort(),
        };
      },
    };
    const create = (at: number) => {
      const store = stores[at]!,
        endpoint = input.endpoint(store, 52);
      channels[at] = new ReplicaFactGcChannel(
        provider,
        replicaHistoryGcPorts(endpoint, {
          scope: {
            source: input.source,
            epoch: input.epoch,
            profile: store.profile.hash,
            checkpoint: store.publicationCheckpointSource().header.id,
            protocolEpoch: 1,
            schemaRevision: 52,
          },
          actor: store.configuration.actor,
          local: () => replicaLocalFactGcPlans(store.driver.db, store.configuration),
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
    };
    const retiring = new AutomaticReplicaSync(stores[1]!, provider, 52, 60000);
    try {
      await retiring.start();
      await retiring.retireDevice("a");
      await retiring.stop();
      const raw = stores[1]!.driver.db
        .prepare(
          "SELECT payload FROM replica_peer_records WHERE kind='retirement' AND actor_id='a'"
        )
        .pluck()
        .get() as Uint8Array;
      expect(stores[0]!.receivePeer(raw)).toBe("known");
      const intent = {
        format: "tau-replica-actor-replacement" as const,
        version: 1 as const,
        sourceId: input.source,
        generation: "history-retirement",
        epoch: input.epoch,
        previousActor: "a",
        actor: "replacement",
        retirement: bytesHash(raw),
        id: randomUUID(),
        phase: "pending" as const,
      };
      expect(
        stores[0]!.replaceActor({
          intent,
          expected: stores[0]!.driver.stamp(),
          generation: intent.generation,
        })
      ).toBe("applied");
      for (const [at, store] of stores.entries())
        writeFileSync(
          join(input.directory, `${prefix}-before-${at}.db`),
          store.driver.db.serialize()
        );
      create(0);
      create(1);
      await syncs[1]!.start();
      await syncs[0]!.start();
      for (let n = 0; n < 8; n++) for (const sync of syncs) await sync.flush();
      expect(stores.every(store => !store.resourceCollectionHeld())).toBe(true);
      expect(
        channels.every(
          channel =>
            channel.status.find(item => item.id === mark.nonce)?.phase ===
            (committed ? "done" : "aborted")
        )
      ).toBe(true);
      for (const [at, store] of stores.entries()) {
        expect(
          store.driver.db.prepare("SELECT id FROM replica_events ORDER BY id").pluck().all()
        ).toEqual(committed ? ["a#1", "a#2"] : ["a#1"]);
        // 授权迟于原件送达时，已结束的回收不能仍在等待本机核准。
        expect(store.backlog().waiting).toBe(false);
        expect(
          Number(
            store.driver.db
              .prepare("SELECT count(*) FROM content_history_versions WHERE state IS NULL")
              .pluck()
              .get()
          )
        ).toBe(committed ? 3 : 0);
        writeFileSync(
          join(input.directory, `${prefix}-final-${at}.db`),
          store.driver.db.serialize()
        );
      }
      for (let at = 0; at < 2; at++) {
        await syncs[at]!.stop();
        const image = stores[at]!.driver.db.serialize(),
          configuration = stores[at]!.configuration;
        stores[at]!.close();
        stores[at] = await ReplicaStore.open(
          open(image),
          configuration,
          input.policies,
          undefined,
          undefined,
          standardReplicaCodecs,
          { ...input.options, initialization: "resume" }
        );
        create(at);
      }
      const beforeCold = puts;
      for (const sync of syncs) {
        await sync.start();
        await sync.flush();
      }
      expect(puts - beforeCold).toBe(0);
      for (const [at, store] of stores.entries())
        writeFileSync(
          join(input.directory, `${prefix}-cold-${at}.db`),
          store.driver.db.serialize()
        );
      const coldPuts = puts - beforeCold;
      stores[0]!.write(db =>
        db
          .prepare("INSERT INTO history_holders VALUES('post-retirement-holder',?)")
          .run(canonicalJson(["document", "v3"]))
      );
      for (let n = 0; n < 2; n++) for (const sync of syncs) await sync.flush();
      for (const [at, store] of stores.entries()) {
        expect(
          store.driver.db
            .prepare("SELECT version_id FROM history_holders WHERE id='post-retirement-holder'")
            .pluck()
            .get()
        ).toBe(canonicalJson(["document", "v3"]));
        expect(
          store.driver.db.prepare("SELECT id FROM replica_events ORDER BY id").pluck().all()
        ).toEqual(committed ? ["a#1", "a#2", "replacement#1"] : ["a#1", "replacement#1"]);
        writeFileSync(
          join(input.directory, `${prefix}-post-${at}.db`),
          store.driver.db.serialize()
        );
      }
      expect(eventPuts).toEqual(["replacement#1"]);
      writeFileSync(
        join(input.directory, `${prefix}.json`),
        canonicalJson({
          committed,
          coldPuts,
          eventPuts,
          plan: plan.id,
          objects: [...selected].map(([name, bytes]) => ({
            name,
            bytes: Buffer.from(bytes).toString("hex"),
          })),
        })
      );
    } finally {
      await retiring.stop();
      for (const sync of syncs) await sync.stop();
      for (const store of stores) store.close();
    }
  }
}

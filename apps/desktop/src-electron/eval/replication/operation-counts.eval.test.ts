import { afterEach, expect, it } from "vitest";
import OperationTable from "../../main/modules/tables/operation";
import { closeOperationReplicas, operationCountReplica } from "./operation-counts-fixture";
import { exchange } from "./fixture";

afterEach(closeOperationReplicas);

it("三台设备同日活动精确累加，重复增量不重复计数，明细始终留在各自设备", async () => {
  const left = await operationCountReplica("pc"),
    right = await operationCountReplica("phone", left.store.checkpoint()),
    third = await operationCountReplica("tablet", left.store.checkpoint()),
    at = new Date(2026, 11, 11, 12).getTime();
  for (const [peer, targets] of [
    [left, [1, 2, 2]],
    [right, [1, 3, 4, 4]],
    [third, [1, 2, 2, 5]],
  ] as const) {
    for (const id of targets) OperationTable.insertOperation(peer.db, "card", "update", id, at);
    OperationTable.getOperationDailyCounts(peer.db, 2026);
  }
  await exchange(left.store, right.store);
  await exchange(right.store, left.store);
  await exchange(third.store, left.store, true);
  await exchange(left.store, third.store, true);
  await exchange(third.store, right.store);
  for (const peer of [left, right, third]) {
    expect(OperationTable.getOperationDailyCounts(peer.db, 2026)).toEqual([
      { time: "2026-12-11", count: 8 },
    ]);
    expect(peer.store.outcomes().filter(outcome => outcome.status === "conflict")).toEqual([]);
  }
  expect(left.db.prepare("SELECT operation_id FROM operation ORDER BY id").pluck().all()).toEqual([
    1, 2, 2,
  ]);
  expect(right.db.prepare("SELECT operation_id FROM operation ORDER BY id").pluck().all()).toEqual([
    1, 3, 4, 4,
  ]);
  expect(third.db.prepare("SELECT operation_id FROM operation ORDER BY id").pluck().all()).toEqual([
    1, 2, 2, 5,
  ]);
  await exchange(left.store, right.store);
  expect(OperationTable.getOperationDailyCounts(right.db, 2026)).toEqual([
    { time: "2026-12-11", count: 8 },
  ]);
  OperationTable.insertOperation(left.db, "card", "update", 5, at);
  OperationTable.getOperationDailyCounts(left.db, 2026);
  await exchange(left.store, right.store);
  await exchange(left.store, third.store);
  expect(OperationTable.getOperationDailyCounts(right.db, 2026)).toEqual([
    { time: "2026-12-11", count: 9 },
  ]);
  expect(OperationTable.getOperationDailyCounts(third.db, 2026)).toEqual([
    { time: "2026-12-11", count: 9 },
  ]);
});

it("Rust 结算日桶经原生捕获转换和正式增量与桌面收敛，回放不产生额外统计效果", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs"),
    { tmpdir } = await import("node:os"),
    { join } = await import("node:path"),
    { default: Database } = await import("better-sqlite3"),
    { default: schema } = await import("@tau/db-schema/schema/main.sql?raw"),
    { default: declarations } = await import("@tau/db-schema/schema/main/10_core.replication"),
    { readReplicationCatalog } = await import("@tau/database-replication/catalog"),
    { ReplicaStore } = await import("@tau/database-replication/store"),
    { ReplicaDriver } = await import("../../main/modules/database-replication/driver"),
    { mainReplicaStoreOptions } = await import("@tau/database-replication/main/storage"),
    { convertCapturedSource } = await import("@tau/database-replication/captured-source"),
    { nativeResourcePort, nativeCaptureTail } = await import("./native-resource-port");
  const directory = mkdtempSync(join(tmpdir(), "tau-actor-counts-native-")),
    file = join(directory, "main.db"),
    db = new Database(file);
  let port: ReturnType<typeof nativeResourcePort> | undefined,
    mobile: import("@tau/database-replication/store").ReplicaStore | undefined;
  try {
    db.exec(schema);
    db.exec(
      "INSERT INTO library_identity VALUES(1,'operation-counts','daily-base',NULL,1);INSERT INTO schema_meta VALUES('local_generation','generation',1)"
    );
    const policies: Record<string, import("@tau/db-schema/replication").TablePolicy> =
      Object.fromEntries(
        readReplicationCatalog(db).map(table => [
          table.name,
          table.name === "operation_daily_actor_counts"
            ? declarations.operation_daily_actor_counts.policy
            : { scope: "local" },
        ])
      );
    const options = mainReplicaStoreOptions(policies, {}),
      identity = { source: "operation-counts", epoch: "epoch", actor: "phone" };
    mobile = await ReplicaStore.open(
      new ReplicaDriver({}, db),
      identity,
      policies,
      undefined,
      undefined,
      undefined,
      options
    );
    const desktop = await operationCountReplica("pc", mobile.checkpoint()),
      configuration = {
        sourceId: identity.source,
        generation: "generation",
        epoch: identity.epoch,
        actor: identity.actor,
        profileHash: mobile.profile.hash,
        tables: ["operation_daily_actor_counts"],
      },
      state = db.prepare("SELECT * FROM replica_state").get() as Record<string, unknown>;
    mobile.close({ keepDatabase: true });
    mobile = undefined;
    db.exec("DELETE FROM replica_state");
    port = nativeResourcePort(directory, join(directory, "native.log"), {
      test: "database::capture::tests::native_capture_ports",
      environment: { TAU_NATIVE_CAPTURE_DB: file },
      marker: "TAU_NATIVE_CAPTURE_REPLY:",
    });
    const native = port;
    await native.request({ action: "configure", configuration });
    const keys = Object.keys(state);
    db.prepare(
      `INSERT INTO replica_state(${keys.join(",")}) VALUES(${keys.map(() => "?").join(",")})`
    ).run(...Object.values(state));
    const at = new Date(2026, 11, 11, 12).getTime();
    await native.request({
      action: "write",
      sql: `INSERT INTO operation(operation_time,operation_id,operation_content_type) VALUES(${at},1,'card'),(${at + 1},1,'card'),(${at + 2},2,'card')`,
    });
    await native.request({ action: "settleOperationCounts", now: at + 10 });
    const access: import("@tau/database-replication/captured-source").CapturedSourceAccess = {
      observe: () =>
        native.request({ action: "observe", scope: { database: "library", configuration } }),
      tail: input => nativeCaptureTail(native, configuration, input),
      async snapshot() {
        const value = await native.request<{ stamp: string; image: string }>({
          action: "snapshot",
        });
        return { stamp: value.stamp, image: Buffer.from(value.image, "base64") };
      },
      async inverse(receipt) {
        return Buffer.from(
          await native.request<string>({
            action: "inverse",
            scope: { database: "library", configuration },
            receipt,
          }),
          "base64"
        );
      },
      commit: input =>
        native.request({
          action: "convert",
          scope: { database: "library", configuration },
          ...input,
          bytes: Buffer.from(input.bytes).toString("base64"),
        }),
      check: () => {
        if (!db.open) throw new Error("fixture closed");
      },
    };
    expect(
      await convertCapturedSource(access, {
        configuration,
        policies,
        storeOptions: { ...options, initialization: "resume" },
        createDriver: image => new ReplicaDriver({}, Buffer.from(image)),
      })
    ).toMatchObject({ status: "committed", converted: 1, pending: false });
    mobile = await ReplicaStore.open(
      new ReplicaDriver({}, db),
      identity,
      policies,
      undefined,
      undefined,
      undefined,
      { ...options, initialization: "resume" }
    );
    for (const id of [1, 3, 4])
      OperationTable.insertOperation(desktop.db, "card", "update", id, at);
    OperationTable.getOperationDailyCounts(desktop.db, 2026);
    await exchange(mobile, desktop.store);
    await exchange(desktop.store, mobile);
    for (const connection of [db, desktop.db])
      expect(OperationTable.getOperationDailyCounts(connection, 2026)).toEqual([
        { time: "2026-12-11", count: 5 },
      ]);
    expect(db.prepare("SELECT operation_id FROM operation ORDER BY id").pluck().all()).toEqual([
      1n,
      1n,
      2n,
    ]);
    expect(
      desktop.db.prepare("SELECT operation_id FROM operation ORDER BY id").pluck().all()
    ).toEqual([1, 3, 4]);
  } finally {
    mobile?.close({ keepDatabase: true });
    await port?.close();
    if (db.open) db.close();
    rmSync(directory, { recursive: true, force: true });
  }
}, 120000);

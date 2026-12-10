import type { ReplicaFieldOriginalRequest } from "@tau/database-replication/field-original";
import { PlannedReplicaEndpoint } from "@tau/database-replication/planned-endpoint";
import { ReplicaStore } from "@tau/database-replication/store";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { canonicalJson, type FieldValue, type TablePolicy } from "@tau/db-schema/replication";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";

const hash = (value: FieldValue) => createHash("sha256").update(canonicalJson(value)).digest("hex");
const original: FieldValue = { kind: "values", values: [{ kind: "blob", value: "00ff80" }] };
const changed: FieldValue = { kind: "values", values: [{ kind: "blob", value: "fe008001" }] };
const policies: Record<string, TablePolicy> = { records: { identity: "natural" } };

for (const platform of ["node", "wasm"] as const)
  it(`${platform}字段原件按来源点查，旧值被清空及纯新增升级重开后仍可验证且不改变原队列`, async () => {
    const directory = resolve("../../output/replica-business/field-original", randomUUID());
    mkdirSync(directory, { recursive: true });
    const runtime = platform === "wasm" ? await WasmReplicaRuntime.create() : undefined;
    const driver = runtime ? runtime.open() : new ReplicaDriver();
    driver.db.exec(
      "CREATE TABLE records(id TEXT PRIMARY KEY NOT NULL,payload BLOB,label TEXT NOT NULL);INSERT INTO records VALUES('row',x'00FF80','原始标签')"
    );
    const configuration = { source: "field-original", epoch: "epoch", actor: "a" };
    let store = await ReplicaStore.open(
      driver,
      configuration,
      policies,
      undefined,
      undefined,
      {},
      { protocolEpoch: 1 }
    );
    try {
      const previous = store.profile,
        row = [...store.logicalRowPages("records")][0]![0]!,
        field = previous.tables
          .find(table => table.name === "records")!
          .fields.find(field => field.columns[0] === "payload")!.id;
      const baseline: ReplicaFieldOriginalRequest = {
        source: configuration.source,
        epoch: configuration.epoch,
        row: row.ref,
        field,
        origin: { kind: "baseline", checkpoint: store.publicationCheckpointSource().header.id },
        sha256: hash(original),
      };
      store.write(db =>
        db.exec("UPDATE records SET payload=x'FE008001',label='实际修改' WHERE id='row'")
      );
      const version = store.logicalRow(row.ref)!.fields[field]!;
      const event: ReplicaFieldOriginalRequest = {
        ...baseline,
        origin: { kind: "event", id: version.event },
        sha256: hash(changed),
      };
      store.write(db => db.exec("UPDATE records SET payload=NULL WHERE id='row'"));
      const check = () => {
        const before = driver.db.serialize();
        expect(store.fieldOriginal(baseline)).toEqual({
          originalProfile: previous.hash,
          field: row.fields[field],
        });
        expect(store.fieldOriginal(event)).toEqual({
          originalProfile: previous.hash,
          field: version,
        });
        expect(
          store.fieldOriginal({ ...event, row: { ...row.ref, birth: "wrong-birth" } })
        ).toBeUndefined();
        expect(
          store.fieldOriginal({ ...event, origin: { kind: "event", id: "missing#1" } })
        ).toBeUndefined();
        expect(() => store.fieldOriginal({ ...event, source: "another-library" })).toThrow(
          "REPLICA_FIELD_ORIGINAL_INVALID"
        );
        expect(() => store.fieldOriginal({ ...event, epoch: "another-epoch" })).toThrow(
          "REPLICA_FIELD_ORIGINAL_INVALID"
        );
        expect(() =>
          store.fieldOriginal({
            ...baseline,
            origin: { kind: "baseline", checkpoint: "another-checkpoint" },
          })
        ).toThrow("REPLICA_FIELD_ORIGINAL_INVALID");
        expect(() => store.fieldOriginal({ ...event, sha256: hash(original) })).toThrow(
          "REPLICA_FIELD_ORIGINAL_INVALID"
        );
        expect(driver.db.serialize()).toEqual(before);
      };
      check();
      store.close({ keepDatabase: true });
      driver.db.exec("ALTER TABLE records ADD COLUMN extra BLOB");
      const options = {
        protocolEpoch: 1,
        previousProfiles: [previous],
        initialization: "resume" as const,
      };
      store = await ReplicaStore.open(
        driver,
        configuration,
        policies,
        undefined,
        undefined,
        {},
        options
      );
      check();
      store.close({ keepDatabase: true });
      store = await ReplicaStore.open(
        driver,
        configuration,
        policies,
        undefined,
        undefined,
        {},
        options
      );
      check();
      const planning = await WasmReplicaRuntime.create();
      const absent = hash({ kind: "values", values: [{ kind: "null" }] });
      expect(store.fieldOriginal({ ...baseline, field: "extra", sha256: absent })).toBeUndefined();
      expect(store.fieldOriginal({ ...event, field: "extra", sha256: absent })).toBeUndefined();
      const endpoint = new PlannedReplicaEndpoint(
        {
          check() {},
          createDriver: image => planning.open(image),
          async request(input) {
            if (input.command === "stamp") return { token: driver.stamp() };
            if (input.command === "snapshot")
              return {
                token: driver.stamp(),
                image: Buffer.from(driver.db.serialize()).toString("base64"),
              };
            throw new Error("点查原件不能提交变化集");
          },
        },
        configuration,
        policies,
        {},
        options
      );
      const beforePlanning = driver.db.serialize();
      try {
        await endpoint.initialize();
        expect(await endpoint.fieldOriginal(baseline)).toEqual(store.fieldOriginal(baseline));
        expect(await endpoint.fieldOriginal(event)).toEqual(store.fieldOriginal(event));
        await expect(endpoint.fieldOriginal({ ...event, sha256: hash(original) })).rejects.toThrow(
          "REPLICA_FIELD_ORIGINAL_INVALID"
        );
        expect(driver.db.serialize()).toEqual(beforePlanning);
      } finally {
        await endpoint.close();
      }
      writeFileSync(join(directory, "healthy.db"), driver.db.serialize());
      writeFileSync(
        join(directory, "witness.json"),
        canonicalJson({ baseline, event, previous, current: store.profile })
      );

      // 原事件分叉或损坏不能成为清理后恢复的授权；拒绝读取也不能覆盖损坏输入。
      driver.db.prepare("UPDATE replica_events SET equivocated=1 WHERE id=?").run(version.event);
      const disputed = driver.db.serialize();
      expect(() => store.fieldOriginal(event)).toThrow("REPLICA_FIELD_ORIGINAL_INVALID");
      expect(driver.db.serialize()).toEqual(disputed);
      driver.db
        .prepare("UPDATE replica_events SET equivocated=0,payload=x'FF' WHERE id=?")
        .run(version.event);
      const damaged = driver.db.serialize();
      expect(() => store.fieldOriginal(event)).toThrow();
      expect(driver.db.serialize()).toEqual(damaged);
      writeFileSync(join(directory, "damaged.db"), damaged);
      const record = driver.db
        .prepare(
          "SELECT r.id AS row_key,r.baseline FROM replica_rows r JOIN replica_identity i USING(id) WHERE i.table_name='records'"
        )
        .get() as { row_key: string; baseline: Buffer };
      const end = record.baseline.indexOf(124, 4);
      const overBudget = Buffer.concat([
        record.baseline.subarray(0, 4),
        Buffer.from("4294967295|"),
        record.baseline.subarray(end + 1),
      ]);
      driver.db
        .prepare("UPDATE replica_rows SET baseline=? WHERE id=?")
        .run(overBudget, record.row_key);
      const oversized = driver.db.serialize();
      expect(() => store.fieldOriginal(baseline)).toThrow();
      expect(driver.db.serialize()).toEqual(oversized);
      writeFileSync(join(directory, "oversized.db"), oversized);
      console.log(`[field-original] ${directory}`);
    } finally {
      store.close();
    }
  }, 30000);

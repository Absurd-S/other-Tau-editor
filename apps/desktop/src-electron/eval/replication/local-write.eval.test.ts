import { expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";
import { requireMainReplicationPolicies } from "@tau/db-schema/main-replication";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { ReplicaStore } from "@tau/database-replication/store";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { desktopReplicaCodecs } from "../../main/modules/database-replication/codecs";
import { desktopMainReplicaStoreOptions } from "../../main/modules/database-replication/main-storage";

const source = process.env.TAU_REPLICA_WRITE_SOURCE;
it.skipIf(!source)(
  "在已启用增量复制的主库副本测量本地写入，回滚和重开后数据一致",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "tau-write-"));
    const file = join(dir, "copy.db");
    try {
      if (!source) throw new Error("缺少基准数据库");
      const input = new Database(source, { readonly: true, fileMustExist: true });
      try {
        await input.backup(file);
      } finally {
        input.close();
      }
      const db = new Database(file);
      const driver = new ReplicaDriver({}, db);
      const identity = db
        .prepare(
          "select source_id as source,epoch,actor_id as actor from replica_state where id='main'"
        )
        .get() as { source: string; epoch: string; actor: string };
      const policies = requireMainReplicationPolicies(readReplicationCatalog(db));
      const store = await ReplicaStore.open(
        driver,
        identity,
        policies,
        undefined,
        undefined,
        desktopReplicaCodecs,
        {
          ...desktopMainReplicaStoreOptions(policies),
          initialization: "resume",
          backgroundPlan: async () => {
            throw new Error("unexpected full replay");
          },
          onReconcileNeeded: () => undefined,
        }
      );
      let id: number | bigint;
      try {
        store.reconcile();
        const count = () =>
          db.prepare("SELECT count(*) FROM replica_outbox").pluck().get() as bigint;
        const before = count();
        const group = db.prepare("SELECT id FROM todo_group LIMIT 1").pluck().get() as bigint;
        const add = db.prepare(
          "INSERT INTO todo_item(group_id,title,create_time,update_time) VALUES(?,?,1,1)"
        );
        id = store.write(() => add.run(group, "probe").lastInsertRowid);
        const edit = db.prepare("UPDATE todo_item SET title=? WHERE id=?");
        const measure = (name: string, n: number, body: (i: number) => void) => {
          const times: number[] = [];
          const cpu = process.cpuUsage();
          for (let i = 0; i < n; i++) {
            const start = performance.now();
            store.write(() => body(i));
            times.push(performance.now() - start);
          }
          const usage = process.cpuUsage(cpu);
          times.sort((a, b) => a - b);
          console.log(
            name,
            JSON.stringify({
              n,
              mean: times.reduce((a, b) => a + b, 0) / n,
              p50: times[Math.ceil(n * 0.5) - 1],
              p95: times[Math.ceil(n * 0.95) - 1],
              p99: times[Math.ceil(n * 0.99) - 1],
              max: times[n - 1],
              cpuMs: (usage.user + usage.system) / 1000,
              rss: process.memoryUsage().rss,
            })
          );
        };
        measure("edit", 100, i => edit.run("probe" + i, id));
        measure("batch100", 1, () => {
          for (let i = 0; i < 100; i++) add.run(group, "batch" + i);
        });
        measure("batch1000", 1, () => {
          for (let i = 0; i < 1000; i++) add.run(group, "import" + i);
        });
        expect(count()).toBe(before + 103n);
        expect(() =>
          store.write(() => {
            add.run(group, "rollback");
            throw new Error("abort probe");
          })
        ).toThrow("abort probe");
        expect(count()).toBe(before + 103n);
        expect(db.pragma("foreign_key_check")).toEqual([]);
      } finally {
        store.close();
      }
      const reopened = new Database(file, { readonly: true });
      try {
        expect(reopened.pragma("quick_check", { simple: true })).toBe("ok");
        expect(reopened.prepare("SELECT title FROM todo_item WHERE id=?").pluck().get(id)).toBe(
          "probe99"
        );
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  300000
);

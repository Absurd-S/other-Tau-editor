import { expect, it, vi } from "vitest";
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
import { buildIncrementalReader } from "./fixture";
import { desktopIncrementalPlanner } from "../../main/modules/database-replication/incremental-plan";
import { managedReplicaDatabase } from "../../main/modules/database-replication/managed";
import { executeDatabaseCommand } from "../../main/modules/database-command";
import TodoItemTable from "../../main/modules/tables/todo-item";
vi.mock("electron");
vi.mock("../../main/modules/video-note-index-queue");

const source = process.env.TAU_REPLICA_WRITE_SOURCE;
it.skipIf(!source)(
  "在已启用增量复制的主库副本测量本地写入，回滚和重开后数据一致",
  async () => {
    const reader = await buildIncrementalReader();
    const controller = new AbortController();
    let planner: ReturnType<typeof desktopIncrementalPlanner> | undefined;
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
      planner = desktopIncrementalPlanner(policies, controller.signal, reader.entry);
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
          incrementalPlanner: planner,
          backgroundPlan: async () => {
            throw new Error("unexpected full replay");
          },
          onReconcileNeeded: () => undefined,
        }
      );
      let id: number | bigint;
      try {
        store.reconcile();
        await store.warmIncrementalPlanner();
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
        const measureBatch = async <T>(
          kind: string,
          background: boolean,
          n: number,
          body: () => T | Promise<T>
        ) => {
          const start = performance.now();
          let last = start,
            gap = 0;
          const timer = setInterval(() => {
            const now = performance.now();
            gap = Math.max(gap, now - last);
            last = now;
          }, 1);
          try {
            return await body();
          } finally {
            clearInterval(timer);
            const end = performance.now();
            console.log(
              kind,
              JSON.stringify({
                background,
                n,
                total: end - start,
                mainGap: Math.max(gap, end - last),
              })
            );
          }
        };
        const assertBackgroundEvent = (size: number) => {
          expect(
            store.diagnostics
              .snapshot()
              .recent.filter(e => e.phase === "capture" && e.action === "transaction")
              .at(-1)
          ).toMatchObject({ count: size, outcome: "applied" });
        };
        for (const n of [100, 1000]) {
          for (let pass = 0; pass < 3; pass++) {
            for (const background of pass % 2 ? [false, true] : [true, false]) {
              const prefix = "probe-" + n + "-" + pass + "-" + Number(background) + "-";
              const insert = () => {
                for (let i = 0; i < n; i++) add.run(group, prefix + i);
              };
              await measureBatch("BATCH", background, n, () =>
                background ? store.writeBatch(insert) : store.write(insert)
              );
              if (background) assertBackgroundEvent(n);
              expect(
                db
                  .prepare("select count(*) from todo_item where title glob ? and create_time=1")
                  .pluck()
                  .get(prefix + "*")
              ).toBe(BigInt(n));
            }
          }
          await store.warmIncrementalPlanner();
        }
        expect(count()).toBe(before + 113n);
        const managed = managedReplicaDatabase(store);
        const ids = db
          .prepare(
            "SELECT id FROM todo_item WHERE create_time=1 AND title GLOB 'probe-1000-2-1-*' ORDER BY id"
          )
          .safeIntegers(false)
          .pluck()
          .all() as number[];
        expect(ids).toHaveLength(1000);
        const handler = TodoItemTable.getListenEvents()["todo:batch-update"];
        for (let pass = 0; pass < 3; pass++) {
          for (const background of pass % 2 ? [true, false] : [false, true]) {
            const initial = count();
            const input = { action: "setPriority", ids, priority: "high" } as const;
            const edited = await measureBatch("PRIORITY", background, ids.length, () =>
              background
                ? executeDatabaseCommand(managed, handler, managed, input)
                : TodoItemTable.batchUpdate(managed, input)
            );
            expect(edited.updatedIds).toEqual(ids);
            expect(count()).toBe(initial + 1n);
            if (background) assertBackgroundEvent(ids.length);
            await executeDatabaseCommand(managed, handler, managed, {
              action: "restoreSnapshot",
              snapshot: edited.undoSnapshot,
            });
            assertBackgroundEvent(ids.length);
            expect(count()).toBe(initial + 2n);
            expect(
              db
                .prepare(
                  "SELECT count(*) FROM todo_item WHERE create_time=1 AND title GLOB 'probe-1000-2-1-*' AND priority='none'"
                )
                .pluck()
                .get()
            ).toBe(1000n);
          }
        }
        const removing = ids.slice(0, 100);
        const deleted = await executeDatabaseCommand(managed, handler, managed, {
          action: "delete",
          ids: removing,
        });
        expect(deleted.updatedIds).toEqual(removing);
        assertBackgroundEvent(removing.length);
        expect(
          db
            .prepare("SELECT count(*) FROM todo_item WHERE id IN (SELECT value FROM json_each(?))")
            .pluck()
            .get(JSON.stringify(removing))
        ).toBe(0n);
        // 只对副本中已有的记录执行普通字段修改，避免假造正文和白板协议载荷。
        for (const [table, field] of [
          ["articles", "is_top"],
          ["cards", "is_top"],
          ["project", "pinned"],
          ["diary_entries", "update_time"],
          ["white_boards", "update_time"],
        ] as const) {
          const key = db.prepare(`SELECT id FROM ${table} ORDER BY id LIMIT 1`).pluck().get() as
            | bigint
            | undefined;
          if (key === undefined) continue;
          const update = db.prepare(
            `UPDATE ${table} SET ${field}=${field === "update_time" ? "update_time+1" : "1-COALESCE(" + field + ",0)"} WHERE id=?`
          );
          const initial = count();
          measure(table, 20, () => update.run(key));
          expect(count()).toBe(initial + 20n);
        }
        const put = db.prepare(
          "INSERT INTO plugin_kv(plugin_id,key,value,update_time) VALUES('replication-probe','edit',?,?) ON CONFLICT(plugin_id,key) DO UPDATE SET value=excluded.value,update_time=excluded.update_time"
        );
        measure("plugin_kv", 20, i => put.run(JSON.stringify(i), i + 1));
        await store.warmIncrementalPlanner();
        const committed = count();
        expect(() =>
          store.write(() => {
            add.run(group, "rollback");
            throw new Error("abort probe");
          })
        ).toThrow("abort probe");
        expect(count()).toBe(committed);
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
      controller.abort();
      await planner?.drain();
      rmSync(reader.directory, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  },
  300000
);

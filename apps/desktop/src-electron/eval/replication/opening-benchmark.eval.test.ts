// @vitest-environment node
import { it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import * as mirrors from "@tau/database-replication/fact-mirror";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { ReplicaStore } from "@tau/database-replication/store";
import { auditMainReplicationCatalog } from "@tau/db-schema/main-replication";
import * as images from "../../main/modules/database-replication/verified-image";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { desktopReplicaCodecs } from "../../main/modules/database-replication/codecs";
import { desktopMainReplicaStoreOptions } from "../../main/modules/database-replication/main-storage";
import { initializeReplicaMainSchema } from "../../main/modules/main-schema";

vi.mock("electron");
const now = () => performance.now();

it.runIf(process.env.TAU_OPEN_BENCH === "1")(
  "桌面主库回执命中时的开库分段耗时",
  async () => {
    const folder = resolve("../../output/replica-opening", randomUUID());
    mkdirSync(folder, { recursive: true });
    const directory = mkdtempSync(join(tmpdir(), "tau-open-"));
    const configuration = { source: randomUUID(), epoch: randomUUID(), actor: randomUUID() };
    const verificationHost = { getPath: () => directory };
    const createMirror = mirrors.createFactMirror,
      verify = images.verifiedReplicaImage;
    let mirror = 0,
      digest = 0,
      pages = 0,
      foreign = 0,
      hit = false;
    const mirrorSpy = vi.spyOn(mirrors, "createFactMirror").mockImplementation((...args) => {
      const start = now();
      const result = createMirror(...args);
      mirror += now() - start;
      return result;
    });
    const imageSpy = vi
      .spyOn(images, "verifiedReplicaImage")
      .mockImplementation((app, db, scope, day, operation, read) => {
        const start = now();
        const result = verify(app, db, scope, day, operation, (buffer, first) => {
          const before = now();
          read(buffer, first);
          pages += now() - before;
        });
        if (operation === "read") {
          digest += now() - start;
          hit = result === true;
        }
        return result;
      });
    try {
      for (const [rows, paddingMiB] of [
        [1000, 0],
        [10000, 0],
        [51370, 0],
        [51370, 256],
        [51370, 1024],
      ]) {
        // 各组同步 SQLite 工作之间让出事件循环，供评测进程处理消息。
        await setImmediate();
        const file = join(directory, rows + "-" + paddingMiB + ".db");
        const db = new Database(file);
        console.log("准备开库样本", { rows, paddingMiB, folder });
        initializeReplicaMainSchema(db, "bench");
        // 固定事实行数，用空闲页单独改变摘要读取量。
        if (paddingMiB) {
          db.exec("CREATE TABLE padding(data BLOB)");
          const pad = db.prepare("INSERT INTO padding VALUES(zeroblob(1048576))");
          db.transaction(() => {
            for (let i = 0; i < paddingMiB; i++) pad.run();
          })();
          db.exec("DROP TABLE padding");
        }
        db.exec("INSERT INTO todo_group(id,title,create_time,update_time) VALUES(1,'bench',1,1)");
        const todo = db.prepare(
          "INSERT INTO todo_item(group_id,title,create_time,update_time) VALUES(1,?,1,1)"
        );
        const plugin = db.prepare("INSERT INTO plugin_kv VALUES('bench',?,?,1)");
        db.transaction(() => {
          for (let i = 0; i < rows; i++) {
            if (i % 2) todo.run("Task " + i);
            else plugin.run(String(i), JSON.stringify({ index: i, label: "record " + i }));
          }
        })();
        db.close();
        const open = async (resume: boolean) => {
          const driver = new ReplicaDriver({ verificationHost }, file);
          const { policies } = auditMainReplicationCatalog(readReplicationCatalog(driver.db));
          return ReplicaStore.open(
            driver,
            configuration,
            policies,
            undefined,
            undefined,
            desktopReplicaCodecs,
            {
              ...desktopMainReplicaStoreOptions(policies),
              initialization: resume ? "resume" : "create",
              backgroundPlan: resume
                ? async () => {
                    throw new Error("回执未命中");
                  }
                : undefined,
            }
          );
        };
        const source = await open(false);
        source.reconcile();
        const pragma = (name: string) => Number(source.driver.db.pragma(name, { simple: true }));
        const sizeMiB = (pragma("page_count") * pragma("page_size")) / 1048576;
        const facts = Number(
          source.driver.db.prepare("SELECT count(*) FROM replica_rows").pluck().get()
        );
        source.close();
        const samples: Record<
          "total" | "open" | "digest" | "pages" | "foreign" | "mirror" | "other",
          number
        >[] = [];
        for (let i = 0; i < 8; i++) {
          digest = pages = foreign = mirror = 0;
          hit = false;
          const start = now();
          const current = await open(true);
          const opened = now();
          const connection = current.driver.db;
          const original = connection.pragma.bind(connection);
          const spy = vi.spyOn(connection, "pragma").mockImplementation((name, options) => {
            if (name !== "foreign_key_check") return original(name, options);
            const before = now();
            const result = original(name, options);
            foreign += now() - before;
            return result;
          });
          const prepared = now();
          await current.prepareOpening(() => Promise.resolve());
          const end = now();
          spy.mockRestore();
          const total = opened - start + end - prepared;
          if (!hit || !pages || !foreign || !mirror)
            throw new Error(JSON.stringify({ hit, pages, foreign, mirror }));
          samples.push({
            total,
            open: opened - start,
            digest,
            pages,
            foreign,
            mirror,
            other: end - prepared - digest - foreign - mirror,
          });
          current.close();
          await setImmediate();
        }
        const result = { rows, paddingMiB, sizeMiB, facts, warmup: samples.shift(), samples };
        writeFileSync(
          join(folder, rows + "-" + paddingMiB + ".json"),
          JSON.stringify(result, null, 2)
        );
        const median = (key: keyof (typeof samples)[number]) =>
          samples.map(sample => sample[key]).sort((a, b) => a - b)[Math.floor(samples.length / 2)];
        console.log("开库中位数（毫秒）", {
          facts,
          sizeMiB,
          total: median("total"),
          open: median("open"),
          digest: median("digest"),
          pagesWithinDigest: median("pages"),
          foreign: median("foreign"),
          mirror: median("mirror"),
        });
      }
    } finally {
      imageSpy.mockRestore();
      mirrorSpy.mockRestore();
      rmSync(directory, { recursive: true, force: true });
    }
  },
  900000
);

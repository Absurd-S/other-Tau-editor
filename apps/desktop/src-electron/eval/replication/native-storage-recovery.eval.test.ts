// @vitest-environment node
import Database from "better-sqlite3";
import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync,
  copyFileSync,
  closeSync,
  openSync,
  readSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";
import { it, expect } from "vitest";
import type { CapturedSourceConfiguration } from "@tau/database-replication/captured-source";
import schema from "@tau/db-schema/schema/main.sql?raw";
import { nativeResourcePort, prepareNativeResourceExecutable } from "./native-resource-port";

// 只读取已闭库的隔离媒体评测，随机中断发生在独立副本中。
function pairedRecovery(input: string, directory: string) {
  const root = realpathSync(input);
  if (!root.startsWith(realpathSync("../../output/replica-business/mobile-resource-browser") + sep))
    throw new Error("expected an isolated media validation");
  const summary = JSON.parse(readFileSync(join(root, "summary.json"), "utf8"));
  expect(summary).toMatchObject({
    fullDeclarations: true,
    nativeDesktopAndFullReplayEqual: true,
    originalFilesUnchanged: true,
  });
  const chunk = Buffer.alloc(512 * 1024);
  const digest = (path: string) => {
    if (!realpathSync(path).startsWith(root + sep)) throw new Error("unexpected external resource");
    const fd = openSync(path, "r");
    try {
      const hash = createHash("sha256");
      for (;;) {
        const count = readSync(fd, chunk);
        if (!count) return hash.digest("hex");
        hash.update(chunk.subarray(0, count));
      }
    } finally {
      closeSync(fd);
    }
  };
  for (const name of ["main.db", "relay.db"]) {
    const wal = join(root, name + "-wal");
    if (existsSync(wal)) expect(statSync(wal).size).toBe(0);
  }
  const file = join(directory, "paired.db");
  const source = join(root, "main.db");
  const relay = join(root, "relay.db");
  const original = digest(source),
    remote = digest(relay);
  copyFileSync(realpathSync(source), file);
  const db = new Database(file, { readonly: true });
  try {
    const configuration = JSON.parse(
      db.prepare("SELECT configuration FROM replica_capture_state").pluck().get() as string
    ) as CapturedSourceConfiguration;
    expect(configuration.tables).toContain("todo_item");
    for (const table of [
      "replica_peer_records",
      "replica_outbox",
      "replica_events",
      "resource_local_files",
    ])
      expect(
        db
          .prepare("SELECT 1 FROM " + table + " LIMIT 1")
          .pluck()
          .get()
      ).toBe(1);
    const inventory = (connection: Database.Database) =>
      (
        connection
          .prepare("SELECT blob_id,file_path FROM resource_local_files ORDER BY blob_id")
          .all() as { blob_id: string; file_path: string }[]
      ).map(row => [row.blob_id, digest(row.file_path)]);
    const files = inventory(db);
    return {
      library: { file, scope: { database: "library", configuration }, expected: [] as number[] },
      verify(connection: Database.Database) {
        // 业务捕获尚未转换，原始发件、发布组及已确认水位必须逐字节不变。
        connection.prepare("ATTACH DATABASE ? AS prior").run(source);
        for (const name of [
          "replica_state",
          "replica_peer_records",
          "replica_events",
          "replica_outbox",
          "replica_publications",
          "resource_blobs",
          "resource_local_files",
        ]) {
          for (const [left, right] of [
            ["main", "prior"],
            ["prior", "main"],
          ])
            expect(
              connection
                .prepare(
                  `SELECT * FROM ${left}.${name} EXCEPT SELECT * FROM ${right}.${name} LIMIT 1`
                )
                .get(),
              name
            ).toBeUndefined();
        }
        expect(inventory(connection)).toEqual(files);
        expect(digest(source)).toBe(original);
        expect(digest(relay)).toBe(remote);
        return { resources: files.length, relaySha256: remote };
      },
    };
  } finally {
    db.close();
  }
}

it.runIf(process.env.TAU_NATIVE_STORAGE_RECOVERY === "1")(
  "原生提交前后进程中断，已提交事实与捕获原件同生，旧任务文件不能污染下一次打开",
  async () => {
    const directory = resolve("../../output/replica-business/native-recovery", randomUUID());
    mkdirSync(directory, { recursive: true });
    const log = join(directory, "native.log"),
      executable = prepareNativeResourceExecutable(log);
    const open = (file: string) =>
      nativeResourcePort(directory, log, {
        executable,
        test: "database::capture::tests::native_capture_ports",
        environment: { TAU_NATIVE_CAPTURE_DB: file },
        marker: "TAU_NATIVE_CAPTURE_REPLY:",
      });
    const seed = Number(process.env.TAU_STORAGE_SEED ?? 20261213);
    let state = seed;
    const random = () => {
      state = (Math.imul(1664525, state) + 1013904223) >>> 0;
      return state;
    };
    const paired = process.env.TAU_STORAGE_PAIRED_RECOVERY
      ? pairedRecovery(process.env.TAU_STORAGE_PAIRED_RECOVERY, directory)
      : undefined;
    const libraries = paired
      ? [paired.library]
      : [0, 1].map(index => {
          const file = join(directory, "lib-" + index + ".db"),
            db = new Database(file);
          const configuration = {
            sourceId: "source-" + index,
            generation: "generation-" + index,
            epoch: "test",
            actor: "actor-" + index,
            profileHash: "a".repeat(64),
            tables: ["todo_item"],
          };
          db.exec(schema);
          db.prepare("INSERT INTO library_identity VALUES(1,?,'base',NULL,1)").run(
            configuration.sourceId
          );
          db.prepare("INSERT INTO schema_meta VALUES('local_generation',?,1)").run(
            configuration.generation
          );
          db.exec("INSERT INTO todo_group(title,create_time,update_time)VALUES('group',1,1)");
          db.close();
          return { file, scope: { database: "library", configuration }, expected: [] as number[] };
        });
    console.info("native-recovery", directory, seed);
    for (let i = 0; i < 100; i++) {
      const target = libraries[i % libraries.length];
      if (!target) throw new Error("missing recovery input");
      const { file, scope, expected } = target;
      const port = open(file),
        task = randomUUID(),
        after = random() >= 0x80000000;
      const input = { action: "storage", payload: { scope, task, command: "open", protocol: 1 } };
      try {
        if (!paired)
          await port.request({ action: "configure", configuration: scope.configuration });
        const { token } = await port.request<{ token: string }>(input);
        const create = {
          action: "storageIo",
          token,
          request: { op: "create", purpose: "changes" },
        };
        const id = Buffer.from(await port.request<string>(create), "base64").toString();
        await port.request({
          action: "storageIo",
          token,
          request: { op: "write", id, offset: 0 },
          bytes: "YQ==",
        });
        if (!after) await port.request({ action: "armCrash" });
        await expect(
          port.request({
            action: "business",
            kind: "transaction",
            sql:
              (paired && !expected.length
                ? "INSERT INTO todo_group(id,title,create_time,update_time) VALUES(1,'group',1,1);"
                : "") +
              `INSERT INTO todo_item(id,group_id,title,create_time,update_time) VALUES(${i + 1},1,'request-${i}',1,1)`,
            crashAfter: true,
          })
        ).rejects.toThrow("exited 93");
        if (after) expected.push(i + 1);
        const recovered = open(file);
        try {
          const next = randomUUID();
          await recovered.request({ ...input, payload: { ...input.payload, task: next } });
          await expect(recovered.request(create)).rejects.toThrow("REPLICA_STORAGE_CLOSED");
          await recovered.request({
            action: "storage",
            payload: { scope, task: next, command: "close" },
          });
          expect(readdirSync(file.replace(/\.db$/, ".storage/work"))).toEqual([]);
        } finally {
          await recovered.close();
        }
        const db = new Database(file);
        try {
          expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
          expect(db.pragma("foreign_key_check")).toEqual([]);
          expect(db.prepare("SELECT id FROM todo_item ORDER BY id").pluck().all()).toEqual(
            expected
          );
          const batches = db
            .prepare("SELECT id,payload_hash FROM replica_capture_batches ORDER BY id")
            .all() as { id: number; payload_hash: string }[];
          expect(batches).toHaveLength(expected.length);
          for (const batch of batches) {
            const hash = createHash("sha256");
            for (const part of db
              .prepare("SELECT bytes FROM replica_capture_parts WHERE batch_id=? ORDER BY part")
              .pluck()
              .all(batch.id) as Buffer[])
              hash.update(part);
            expect(hash.digest("hex")).toBe(batch.payload_hash);
          }
          const evidence = paired?.verify(db);
          if (!paired) expect(db.prepare("SELECT * FROM replica_events").all()).toEqual([]);
          appendFileSync(
            join(directory, "interruptions.jsonl"),
            JSON.stringify({ seed, i, after, committed: expected.length, ...evidence }) + "\n"
          );
        } finally {
          db.close();
        }
      } finally {
        if (port.running) await port.close();
      }
    }
  },
  600000
);

it.runIf(process.env.TAU_STORAGE_BACKLOG === "1")(
  "重开后万笔移动待办积压仍可按序回放，分片大字段不丢原值",
  async () => {
    const directory = resolve("../../output/replica-business/storage-backlog", randomUUID());
    mkdirSync(directory, { recursive: true });
    const file = join(directory, "main.db"),
      log = join(directory, "native.log");
    const db = new Database(file);
    db.exec(schema);
    db.exec(
      "INSERT INTO library_identity VALUES(1,'library','base',NULL,1);INSERT INTO schema_meta VALUES('local_generation','generation',1);INSERT INTO todo_group(title,create_time,update_time) VALUES('records',1,1)"
    );
    const copy = join(directory, "replay.db");
    await db.backup(copy);
    const replay = new Database(copy);
    const { ReplicaDriver } = await import("../../main/modules/database-replication/driver");
    const driver = new ReplicaDriver({}, replay);
    const executable = prepareNativeResourceExecutable(log);
    const port = nativeResourcePort(directory, log, {
      executable,
      test: "database::capture::tests::native_capture_ports",
      environment: { TAU_NATIVE_CAPTURE_DB: file },
      marker: "TAU_NATIVE_CAPTURE_REPLY:",
    });
    try {
      const tables = ["plugin_records", "todo_item"];
      await port.request({
        action: "configure",
        configuration: {
          sourceId: "library",
          generation: "generation",
          actor: "backlog",
          epoch: "queue",
          profileHash: "b".repeat(64),
          tables,
        },
      });
      const started = performance.now();
      let previous = 0;
      for (const total of [100, 1000, 10000, 10001]) {
        for (let i = previous + 1; i <= total; i++) {
          const sql =
            i === 10001
              ? `INSERT INTO plugin_records(id,plugin_id,collection,data,create_time,update_time) VALUES('large','fixture.reading','export',json_object('notes',replace(hex(zeroblob(1048576)),'00','阅读记录 ')),1,1)`
              : `INSERT INTO todo_item(group_id,title,create_time,update_time) VALUES(1,'核验条目 ${i}',${i},${i})`;
          await port.request({ action: "business", kind: "statement", sql });
        }
        await port.request({ action: "reopen" });
        const rows = db
          .prepare(
            "SELECT id,byte_length,payload_hash FROM replica_capture_batches WHERE id>? ORDER BY id"
          )
          .all(previous) as { id: number; byte_length: number; payload_hash: string }[];
        expect(rows.length).toBe(total - previous);
        const parts = db
          .prepare("SELECT bytes FROM replica_capture_parts WHERE batch_id=? ORDER BY part")
          .pluck();
        replay.transaction(() => {
          for (const row of rows) {
            const digest = createHash("sha256");
            const stream = parts.iterate(row.id) as IterableIterator<Buffer>;
            let current: Buffer | undefined;
            let bytes = 0;
            driver.applyChanges(capacity => {
              if (!current?.length) current = stream.next().value;
              if (!current) return new Uint8Array();
              const slice = current.subarray(0, capacity);
              current = current.subarray(slice.length);
              bytes += slice.length;
              digest.update(slice);
              return slice;
            });
            expect(bytes).toBe(row.byte_length);
            expect(digest.digest("hex")).toBe(row.payload_hash);
          }
        })();
        for (const table of tables)
          expect(replay.prepare("SELECT * FROM " + table + " ORDER BY id").all()).toEqual(
            db
              .prepare("SELECT * FROM " + table + " ORDER BY id")
              .safeIntegers(true)
              .all()
          );
        expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
        expect(db.pragma("foreign_key_check")).toEqual([]);
        expect(db.prepare("SELECT count(*) FROM replica_capture_batches").pluck().get()).toBe(
          total
        );
        const result = {
          total,
          ms: performance.now() - started,
          streamBytes: rows.reduce((n, row) => n + row.byte_length, 0),
        };
        console.info("storage-backlog", result);
        appendFileSync(join(directory, "queue.jsonl"), JSON.stringify(result) + "\n");
        previous = total;
      }
    } finally {
      await port.close();
      db.close();
      driver.close();
    }
  },
  1800000
);

import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import wasmUrl from "@sqlite.org/sqlite-wasm/sqlite3.wasm?url";

export interface FilePlanningFixture {
  bytes: number;
  sha256: string;
  tables: string[];
}

self.onmessage = ({ data }: MessageEvent<FilePlanningFixture>) => {
  void run(data).catch(error =>
    self.postMessage({ error: error instanceof Error ? error.message : String(error) })
  );
};
async function run(data: FilePlanningFixture) {
  const runtime = await WasmReplicaRuntime.create({
    wasmUrl,
    planningDirectory: `tau-replica-plan-${crypto.randomUUID().replaceAll("-", "")}`,
  });
  const chunks = async function* () {
    const response = await fetch("/replica-planning-image", { cache: "no-store" });
    if (!response.ok || !response.body) throw new Error("planning input unavailable");
    const reader = response.body.getReader();
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) return;
        // 分片边界不与SQLite页或头对齐，验证接纳不依赖网络分包。
        for (let at = 0; at < next.value.length; at += 65521)
          yield next.value.subarray(at, at + 65521);
      }
    } finally {
      await reader.cancel();
      reader.releaseLock();
    }
  };
  let driver: ReturnType<typeof runtime.open> | undefined;
  const started = performance.now();
  try {
    let corruptRejected = false;
    try {
      await runtime.openFile(chunks(), { ...data, sha256: "0".repeat(64) });
    } catch {
      corruptRejected = true;
    }
    if (!corruptRejected || runtime.planningPool?.getFileCount())
      throw new Error("corrupt import leaked a planning file");
    driver = await runtime.openFile(chunks(), data);
    let busyRejected = false;
    try {
      await runtime.closePlanningFiles();
    } catch {
      busyRejected = true;
    }
    if (!busyRejected) throw new Error("active planner could be removed");
    const imported = driver;
    const counts = data.tables.map(table => ({
      table,
      rows: String(
        imported.db
          .prepare(`SELECT count(*) FROM "${table.replaceAll('"', '""')}"`)
          .pluck()
          .get()
      ),
    }));
    const integrity = driver.db.pragma("integrity_check", { simple: true });
    const foreignKeys = driver.db.pragma("foreign_key_check");
    const fork = driver.fork();
    try {
      fork.db.exec("CREATE TABLE file_probe(id INTEGER PRIMARY KEY,value TEXT)");
      fork.start(["file_probe"]);
      fork.db.transaction(() => fork.db.exec("INSERT INTO file_probe VALUES(1,'独立规划')"))();
      const delta = fork.take();
      const receiver = driver.fork();
      try {
        receiver.db.exec("CREATE TABLE file_probe(id INTEGER PRIMARY KEY,value TEXT)");
        receiver.db.transaction(() => receiver.apply(delta))();
        if (receiver.db.prepare("SELECT value FROM file_probe").pluck().get() !== "独立规划")
          throw new Error("file-backed changeset lost its original value");
      } finally {
        receiver.close();
      }
      if (driver.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='file_probe'").get())
        throw new Error("planning fork changed its source");
      if (fork.db.prepare("SELECT value FROM file_probe").pluck().get() !== "独立规划")
        throw new Error("planning fork lost its transaction");
    } finally {
      fork.close();
    }
    const memoryBytes = runtime.sqlite.wasm.heap8u().buffer.byteLength;
    driver.close();
    driver = undefined;
    if (runtime.planningFiles || runtime.planningPool?.getFileCount())
      throw new Error("closed planner retained a database file");
    await runtime.closePlanningFiles();
    self.postMessage({
      result: {
        counts,
        integrity,
        foreignKeys,
        corruptRejected,
        wasmHeapAllocatedBytes: memoryBytes,
        busyRejected,
        elapsedMs: performance.now() - started,
        filesAfterClose: 0,
      },
    });
  } catch (error) {
    driver?.close();
    await runtime.closePlanningFiles();
    self.postMessage({ error: error instanceof Error ? error.message : String(error) });
  }
}

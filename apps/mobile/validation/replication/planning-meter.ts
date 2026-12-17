import type { FileRequest } from "../../src/services/replica-worker/native-vfs";
import { ReplicaRows as MeterRows } from "@tau/database-replication/rows";
import { WasmReplicaRuntime as MeterRuntime } from "@tau/database-replication/wasm";

export interface PlanningUsage {
  original: number;
  pageCalls: number;
  usedPageBytes: number;
  unusedPageBytes: number;
  pendingPageBytes: number;
  leases: number;
  scatterCalls: number;
  proofCalls: number;
  staleReads: number;
  writes: number;
  peak: number;
  calls: number;
  bridgeMs: number;
  workerGap: number;
  wasmBytes: number;
  scans: { rows: number; ms: number; bridgeMs: number; bytes: number }[];
  currentRows: number;
  sqlitePeak: number;
  checks: { kind: string; ms: number; bytes: number }[];
  counts: { ms: number; bytes: number; calls: number }[];
}

interface SyncFile {
  getSize(): number;
  write(bytes: Uint8Array, options?: { at: number }): number;
  truncate(size: number): void;
  close(): void;
}

// 只装在评测专用 Worker。SQLite 和 OPFS 仍实际执行，统计同步等待与页读写。
export function installPlanningMeter(prefetch: boolean, auditRows?: number) {
  const usage: PlanningUsage = {
    counts: [],
    checks: [],
    wasmBytes: 0,
    sqlitePeak: 0,
    original: 0,
    pageCalls: 0,
    usedPageBytes: 0,
    unusedPageBytes: 0,
    pendingPageBytes: 0,
    leases: 0,
    scatterCalls: 0,
    proofCalls: 0,
    staleReads: 0,
    writes: 0,
    peak: 0,
    calls: 0,
    bridgeMs: 0,
    workerGap: 0,
    scans: [],
    currentRows: 0,
  };
  if (prefetch) installReadAhead();
  const open = MeterRuntime.prototype.openPages;
  let measured = false;
  MeterRuntime.prototype.openPages = function (source, file) {
    // 同页再次取回或租约结束时才结算未用预读，跨阶段留存的页不能提前计为浪费。
    const pending = new Set<number>();
    const { pageSize, pages } = source;
    const header = Math.min(pages, 262144 / pageSize);
    usage.leases++;
    const loaded = (page: number) => {
      if (pending.has(page)) usage.unusedPageBytes += pageSize;
      else {
        pending.add(page);
        usage.pendingPageBytes += pageSize;
      }
    };
    for (let n = 1; n <= header; n++) loaded(n);
    const driver = open.call(
      this,
      {
        ...source,
        read(first, count) {
          const bytes = source.read(first, count);
          if (first + count - 1 > header) for (let n = first; n < first + count; n++) loaded(n);
          return bytes;
        },
        readAhead(page, cached) {
          const batch = source.readAhead?.(page, cached);
          batch?.numbers.forEach(loaded);
          return batch;
        },
        accessed(page, bytes) {
          if (pending.delete(page)) {
            usage.pendingPageBytes -= pageSize;
            usage.usedPageBytes += pageSize;
          }
          source.accessed?.(page, bytes);
        },
        close() {
          usage.unusedPageBytes += pending.size * pageSize;
          usage.pendingPageBytes -= pending.size * pageSize;
          pending.clear();
          source.close();
        },
      },
      file
    );
    if (!measured) {
      measured = true;
      const db = Object.getPrototypeOf(driver.db);
      const pragma = db.pragma;
      const measure = (kind: string, read: () => unknown) => {
        const start = performance.now(),
          bytes = usage.original;
        const value = read();
        usage.checks.push({ kind, ms: performance.now() - start, bytes: usage.original - bytes });
        return value;
      };
      db.pragma = function (sql: string, ...params: unknown[]) {
        const read = () => Reflect.apply(pragma, this, [sql, ...params]);
        return sql.startsWith("foreign_key_check") ? measure(sql, read) : read();
      };
      const statement = Object.getPrototypeOf(driver.db.prepare("SELECT 1"));
      const get = statement.get;
      statement.get = function (...params: unknown[]) {
        const read = () => Reflect.apply(get, this, params);
        return /^SELECT count\(\*\) FROM "(notes|versions)"$/i.test(this.source)
          ? measure(this.source, read)
          : read();
      };
    }
    return driver;
  };
  const create = MeterRuntime.create;
  let sqlite: MeterRuntime["sqlite"];
  MeterRuntime.create = async function (...args) {
    const runtime = await create.apply(this, args);
    sqlite = runtime.sqlite;
    return runtime;
  };
  let lastTick = performance.now();
  function tick() {
    const now = performance.now();
    usage.workerGap = Math.max(usage.workerGap, now - lastTick);
    lastTick = now;
  }
  setInterval(tick, 16);
  Reflect.set(globalThis, "readUsage", () => {
    tick();
    const { capi, wasm } = sqlite;
    usage.wasmBytes = wasm.heap8u().byteLength;
    const ptr = wasm.alloc(16);
    try {
      if (capi.sqlite3_status64(capi.SQLITE_STATUS_MEMORY_USED, ptr, ptr + 8, 1) !== 0)
        throw Error("SQLite status failed");
      usage.sqlitePeak = Number(wasm.peek64(ptr + 8));
    } finally {
      wasm.dealloc(ptr);
    }
    const result = structuredClone(usage);
    usage.workerGap = 0;
    usage.scans = [];
    usage.counts = [];
    usage.checks = [];
    usage.currentRows = 0;
    return result;
  });
  const countBaseline = MeterRows.prototype.baselineCount;
  MeterRows.prototype.baselineCount = function () {
    const start = performance.now(),
      bytes = usage.original,
      calls = usage.calls;
    const result = countBaseline.call(this);
    usage.counts.push({
      ms: performance.now() - start,
      bytes: usage.original - bytes,
      calls: usage.calls - calls,
    });
    return result;
  };
  const scan = MeterRows.prototype.scanCurrentPages;
  MeterRows.prototype.scanCurrentPages = function* (...args) {
    const start = performance.now(),
      bridge = usage.bridgeMs,
      bytes = usage.original;
    let rows = 0;
    for (const page of scan.call(this, auditRows ?? args[0], args[1], args[2], args[3])) {
      rows += page.length;
      yield page;
    }
    usage.scans.push({
      rows,
      ms: performance.now() - start,
      bridgeMs: usage.bridgeMs - bridge,
      bytes: usage.original - bytes,
    });
  };
  const current = MeterRows.prototype.currentPages;
  MeterRows.prototype.currentPages = function* (...args) {
    for (const page of current.apply(this, args)) {
      usage.currentRows += page.length;
      yield page;
    }
  };
  const files = new Map<SyncFile, number>();
  const io: SyncFile = Reflect.get(globalThis, "FileSystemSyncAccessHandle").prototype;
  for (const op of ["write", "truncate", "close"] as const) {
    const run = io[op];
    Reflect.set(io, op, function (this: SyncFile, ...args: unknown[]) {
      let count;
      try {
        count = Reflect.apply(run, this, args);
      } catch (error) {
        console.error(
          "[bench] " +
            JSON.stringify({
              op,
              size: files.get(this),
              at: (args[1] as { at?: number })?.at,
              length: (args[0] as Uint8Array)?.byteLength,
              message: String(error),
              stack: new Error().stack,
              usage,
            })
        );
        throw error;
      }
      if (op === "write" && typeof count === "number") usage.writes += count;
      if (op === "close") files.delete(this);
      else files.set(this, this.getSize());
      usage.peak = Math.max(
        usage.peak,
        [...files.values()].reduce((a, b) => a + b, 0)
      );
      return count;
    });
  }
  // tauplan 临时文件流量与 taupages 主库读取分账。
  const commands = new WeakMap<XMLHttpRequest, FileRequest>();
  const pageRequests = new WeakMap<XMLHttpRequest, "scatter" | "proof" | "read">();
  const sizes = new Map<string, number>();
  const setHeader = XMLHttpRequest.prototype.setRequestHeader;
  XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
    if (name.toLowerCase() === "x-tau-plan") commands.set(this, JSON.parse(value)[1]);
    if (name.toLowerCase() === "x-tau-pages") {
      const [, first, count] = JSON.parse(value);
      pageRequests.set(this, Array.isArray(first) ? "scatter" : count === 0 ? "proof" : "read");
    }
    setHeader.call(this, name, value);
  };
  const send = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function (...args) {
    const start = performance.now();
    const result = Reflect.apply(send, this, args);
    usage.bridgeMs += performance.now() - start;
    usage.calls++;
    const command = commands.get(this);
    if (command) {
      if (this.status !== 200) return result;
      if (command.op === "write") {
        const bytes = (args[0] as Uint8Array).byteLength;
        usage.writes += bytes;
        sizes.set(command.id, Math.max(sizes.get(command.id) ?? 0, command.offset + bytes));
      } else if (command.op === "truncate" || command.op === "import") {
        sizes.set(command.id, command.size);
      } else if (command.op === "dispose") sizes.delete(command.id);
      usage.peak = Math.max(
        usage.peak,
        [...sizes.values()].reduce((a, b) => a + b, 0)
      );
      return result;
    }
    const kind = pageRequests.get(this);
    if (!kind) return result;
    usage.pageCalls++;
    if (kind === "scatter") usage.scatterCalls++;
    if (kind === "proof") usage.proofCalls++;
    if (this.status === 200) usage.original += this.response?.byteLength || 0;
    if (this.status === 409) usage.staleReads++;
    return result;
  };
}

// 实验组在同一租约中按 256 KiB 对齐取页，最多额外缓存 4 MiB。
function installReadAhead() {
  const mount = MeterRuntime.prototype.openPages;
  MeterRuntime.prototype.openPages = function (source, file) {
    const { pageSize, pages } = source;
    const width = 262144 / pageSize;
    const blocks = new Map<number, Uint8Array>();
    return mount.call(
      this,
      {
        ...source,
        read(first, count) {
          if (count === 0) return source.read(first, count);
          const out = new Uint8Array(count * pageSize);
          let done = 0;
          while (done < count) {
            const index = first + done - 1;
            const base = Math.floor(index / width) * width;
            let block = blocks.get(base);
            if (!block) {
              block = source.read(base + 1, Math.min(pages - base, width));
              const firstBlock = blocks.keys().next();
              if (blocks.size >= 16 && !firstBlock.done) blocks.delete(firstBlock.value);
              blocks.set(base, block);
            }
            const offset = index - base;
            const n = Math.min(count - done, width - offset);
            out.set(block.subarray(offset * pageSize, (offset + n) * pageSize), done * pageSize);
            done += n;
          }
          return out;
        },
      },
      file
    );
  };
}

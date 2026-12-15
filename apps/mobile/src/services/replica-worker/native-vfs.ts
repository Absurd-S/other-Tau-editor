import type { Sqlite3Static, Sqlite3Result } from "@sqlite.org/sqlite-wasm";
import type { ReplicaPlanningFiles } from "@tau/database-replication/wasm";

export type FileRequest =
  | { op: "baseline"; id: string; plan: string }
  | { op: "joinDelta"; id: string; plan: string; before: string }
  | { op: "import"; id: string; snapshot: string; size: number; hash: string }
  | { op: "create"; purpose: "plan" | "changes" | "page" }
  | { op: "read"; id: string; offset: number; length: number }
  | { op: "write"; id: string; offset: number }
  | { op: "truncate"; id: string; size: number }
  | { op: "flush" | "dispose"; id: string }
  | { op: "seal"; id: string; size: number; hash: string; slot?: string }
  | { op: "page"; hash: string; limit: number; rollup: boolean }
  | { op: "clear"; rollup: boolean };
export type FileCall = (request: FileRequest, bytes?: Uint8Array) => Uint8Array;
const blockBytes = 32 * 1024;
const cacheBlocks = (2 * 1024 * 1024) / blockBytes;
const readAheadBlocks = (256 * 1024) / blockBytes;
const writeBlocks = (512 * 1024) / blockBytes;
const decode = new TextDecoder();
export function allocate(call: FileCall, purpose: "plan" | "changes" | "page") {
  const id = decode.decode(call({ op: "create", purpose }));
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error("REPLICA_STORAGE_INVALID");
  return id;
}
export function readWindow(call: FileCall, id: string, size: () => number, buffer: Uint8Array) {
  let readStart = 0,
    readEnd = 0,
    next = 0;
  return (bytes: Uint8Array, { at }: { at: number }) => {
    if (!bytes.length) return 0;
    // SQLite 可能逐 KiB 请求。只复用连续读的封口字节，每次重新遍历仍从宿主读取并核对摘要。
    if (at === 0 || at !== next || at + bytes.length > readEnd) {
      const length = Math.min(buffer.length, size() - at);
      const data = call({ op: "read", id, offset: at, length });
      if (data.length !== length) throw new Error("REPLICA_STORAGE_DAMAGED");
      buffer.set(data);
      readStart = at;
      readEnd = at + length;
    }
    next = at + bytes.length;
    bytes.set(buffer.subarray(at - readStart, next - readStart));
    return bytes.length;
  };
}

type Block = { bytes: Uint8Array; start: number; end: number };

// 同步 VFS 只独占本任务的隔离文件。回写前的脏块也参与读取和回滚。
class PlanningFile {
  readonly blocks = new Map<number, Block>();
  size = 0;
  private persisted = 0;
  private previousEnd = -1;
  import(snapshot: string, size: number, hash: string) {
    this.call({ op: "import", id: this.id, snapshot, size, hash });
    this.size = this.persisted = size;
  }
  constructor(
    readonly call: FileCall,
    readonly id = allocate(call, "plan")
  ) {}
  private save(at: number, block: Block) {
    if (block.start >= block.end) return;
    // 只合并连续脏区。整个区间写成前不清标记，短写或空间不足仍可保留原字节。
    const dirty = [block];
    let end = block.end;
    while (end === dirty.length * blockBytes && dirty.length < writeBlocks) {
      const next = this.blocks.get(at + end);
      if (!next || next.start !== 0 || !next.end) break;
      dirty.push(next);
      end += next.end;
    }
    const bytes =
      dirty.length === 1
        ? block.bytes.subarray(block.start, block.end)
        : new Uint8Array(end - block.start);
    if (dirty.length > 1) {
      let offset = 0;
      for (const part of dirty) {
        bytes.set(part.bytes.subarray(part.start, part.end), offset);
        offset += part.end - part.start;
      }
    }
    this.call({ op: "write", id: this.id, offset: at + block.start }, bytes);
    this.persisted = Math.max(this.persisted, at + end);
    for (const part of dirty) {
      part.start = blockBytes;
      part.end = 0;
    }
  }
  append(bytes: Uint8Array) {
    this.call({ op: "write", id: this.id, offset: this.size }, bytes);
    this.size += bytes.length;
    this.persisted = this.size;
  }
  private block(at: number, sequential: boolean) {
    const hit = this.blocks.get(at);
    if (hit) {
      this.blocks.delete(at);
      this.blocks.set(at, hit);
      return hit;
    }
    // 索引回表只取小块，顺序扫描才预读。已有的块可能仍有未刷新的修改。
    let count = 1;
    if (sequential) {
      while (
        count < readAheadBlocks &&
        at + count * blockBytes < this.persisted &&
        !this.blocks.has(at + count * blockBytes)
      )
        count++;
    }
    while (this.blocks.size + count > cacheBlocks) {
      const oldest = this.blocks.entries().next().value;
      if (!oldest) throw new Error("REPLICA_STORAGE_INVALID");
      this.save(...oldest);
      this.blocks.delete(oldest[0]);
    }
    const length = Math.min(this.persisted - at, blockBytes * count);
    const reply =
      length > 0 ? this.call({ op: "read", id: this.id, offset: at, length }) : undefined;
    if (reply && reply.length !== length) throw new Error("REPLICA_STORAGE_DAMAGED");
    for (let i = 0; i < count; i++) {
      const bytes = new Uint8Array(blockBytes);
      if (reply) bytes.set(reply.subarray(i * blockBytes, (i + 1) * blockBytes));
      this.blocks.set(at + i * blockBytes, { bytes, start: blockBytes, end: 0 });
    }
    const block = this.blocks.get(at);
    if (!block) throw new Error("REPLICA_STORAGE_INVALID");
    return block;
  }
  transfer(offset: number, bytes: Uint8Array, write: boolean) {
    if (!Number.isSafeInteger(offset + bytes.length) || offset < 0)
      throw new Error("REPLICA_STORAGE_INVALID");
    const count = write ? bytes.length : Math.max(0, Math.min(bytes.length, this.size - offset));
    for (let done = 0; done < count;) {
      const at = offset + done,
        inside = at % blockBytes,
        n = Math.min(blockBytes - inside, count - done);
      const block = this.block(at - inside, !write && this.previousEnd === at);
      this.previousEnd = write ? -1 : at + n;
      if (write) {
        block.bytes.set(bytes.subarray(done, done + n), inside);
        block.start = Math.min(block.start, inside);
        block.end = Math.max(block.end, inside + n);
        this.size = Math.max(this.size, at + n);
      } else bytes.set(block.bytes.subarray(inside, inside + n), done);
      done += n;
    }
    if (count < bytes.length) bytes.fill(0, count);
    return count;
  }
  truncate(size: number) {
    for (const [at, block] of this.blocks) {
      if (at >= size) this.blocks.delete(at);
      else if (at + blockBytes > size) {
        block.bytes.fill(0, size - at);
        block.end = Math.min(block.end, size - at);
        if (block.start >= block.end) {
          block.start = blockBytes;
          block.end = 0;
        }
      }
    }
    this.call({ op: "truncate", id: this.id, size });
    this.persisted = this.size = size;
  }
  flush() {
    for (const [at, block] of this.blocks) this.save(at, block);
    this.call({ op: "flush", id: this.id });
  }
  dispose() {
    this.blocks.clear();
    this.call({ op: "dispose", id: this.id });
  }
}
// 页规划器已有脏页池，溢出后再由文件块合并跨宿主访问。
export function nativeOverlay(call: FileCall) {
  const file = new PlanningFile(call);
  return {
    read(bytes: Uint8Array, { at }: { at: number }) {
      return file.transfer(at, bytes, false);
    },
    write(bytes: Uint8Array, { at }: { at: number }) {
      return file.transfer(at, bytes, true);
    },
    close: () => file.dispose(),
  };
}

export function installNativeVfs(sqlite: Sqlite3Static, call: FileCall): ReplicaPlanningFiles {
  const { wasm, capi } = sqlite;
  const vfs = new capi.sqlite3_vfs(),
    io = new capi.sqlite3_io_methods();
  const name = "tau-native-plan";
  const files = new Map<string, PlanningFile>();
  const handles = new Map<
    number,
    { path: string; file: PlanningFile; remove: boolean; lock: number }
  >();
  const unlink = (path: string) => {
    const file = files.get(path);
    if (!file) return;
    if ([...handles.values()].some(h => h.file === file)) throw new Error("REPLICA_STORAGE_BUSY");
    file.dispose();
    files.delete(path);
  };
  const safe = (body: () => Sqlite3Result): Sqlite3Result => {
    try {
      return body();
    } catch (error) {
      return error instanceof Error && error.message === "REPLICA_STORAGE_FULL"
        ? capi.SQLITE_FULL
        : capi.SQLITE_IOERR;
    }
  };
  const get = (p: number) => {
    const handle = handles.get(p);
    if (!handle) throw new Error("REPLICA_STORAGE_CLOSED");
    return handle;
  };
  // sqlite-wasm 的声明将 $iVersion 写为 iVersion，structInfo 在运行时挂在构造器上。
  Object.assign(io, { $iVersion: 1 });
  vfs.$iVersion = 1;
  vfs.$szOsFile = Reflect.get(capi.sqlite3_file, "structInfo").sizeof;
  vfs.$mxPathname = 256;
  vfs.$zName = wasm.allocCString(name, false);
  vfs.addOnDispose(vfs.$zName);
  sqlite.vfs.installVfs({
    io: {
      struct: io,
      methods: {
        xRead: (p, dest, n, offset) =>
          safe(() =>
            get(p).file.transfer(Number(offset), wasm.heap8u().subarray(dest, dest + n), false) ===
            n
              ? 0
              : capi.SQLITE_IOERR_SHORT_READ
          ),
        xWrite: (p, src, n, offset) =>
          safe(() => {
            get(p).file.transfer(Number(offset), wasm.heap8u().subarray(src, src + n), true);
            return 0;
          }),
        xSync: p =>
          safe(() => {
            get(p).file.flush();
            return 0;
          }),
        xTruncate: (p, size) =>
          safe(() => {
            get(p).file.truncate(Number(size));
            return 0;
          }),
        xFileSize: (p, out) =>
          safe(() => {
            wasm.poke64(out, BigInt(get(p).file.size));
            return 0;
          }),
        xClose: p =>
          safe(() => {
            const handle = get(p);
            handles.delete(p);
            if (handle.remove) unlink(handle.path);
            else handle.file.flush();
            return 0;
          }),
        xFileControl: () => capi.SQLITE_NOTFOUND,
        xDeviceCharacteristics: () => 0,
        xSectorSize: () => 4096 as Sqlite3Result,
        xLock: (p, lock) =>
          safe(() => {
            get(p).lock = lock;
            return 0;
          }),
        xUnlock: (p, lock) =>
          safe(() => {
            get(p).lock = lock;
            return 0;
          }),
        xCheckReservedLock: (p, out) =>
          safe(() => {
            wasm.poke32(out, get(p).lock >= capi.SQLITE_LOCK_RESERVED ? 1 : 0);
            return 0;
          }),
      },
    },
    vfs: {
      struct: vfs,
      methods: {
        xOpen: (_, z, p, flags, out) =>
          safe(() => {
            const path = z ? wasm.cstrToJs(z) : crypto.randomUUID();
            if (!path || flags & capi.SQLITE_OPEN_READONLY) return capi.SQLITE_CANTOPEN;
            let file = files.get(path);
            if (
              file &&
              (flags & capi.SQLITE_OPEN_EXCLUSIVE ||
                [...handles.values()].some(h => h.file === file))
            )
              return capi.SQLITE_BUSY;
            if (!file) {
              if (!(flags & capi.SQLITE_OPEN_CREATE)) return capi.SQLITE_CANTOPEN;
              file = new PlanningFile(call);
              files.set(path, file);
            }
            handles.set(p, {
              file,
              path,
              remove: !!(flags & capi.SQLITE_OPEN_DELETEONCLOSE),
              lock: 0,
            });
            const f = new capi.sqlite3_file(p);
            f.$pMethods = io.pointer;
            f.dispose();
            if (out) wasm.poke32(out, flags);
            return 0;
          }),
        xAccess: (_, z, _flags, out) =>
          safe(() => {
            wasm.poke32(out, files.has(wasm.cstrToJs(z) ?? "") ? 1 : 0);
            return 0;
          }),
        xDelete: (_, z) =>
          safe(() => {
            unlink(wasm.cstrToJs(z) ?? "");
            return 0;
          }),
        xFullPathname: (_, z, n, out) => (wasm.cstrncpy(out, z, n) < n ? 0 : capi.SQLITE_CANTOPEN),
        xRandomness: (_, n, out) =>
          safe(() => {
            wasm.heap8u().set(crypto.getRandomValues(new Uint8Array(n)), out);
            return n as Sqlite3Result;
          }),
        xSleep: () => 0,
        xCurrentTime: (_, out) =>
          safe(() => {
            wasm.poke64f(out, 2440587.5 + Date.now() / 86400000);
            return 0;
          }),
      },
    },
  });
  return {
    beginJoin(driver, tables) {
      const file = files.get(driver.db.name);
      if (!file || driver.db.inTransaction) throw new Error("REPLICA_STORAGE_INVALID");
      // 旧结构可能在规划中才建表，SQLite diff 要求双方已有同构表，此时沿用 session 捕获。
      const existing = new Set(
        driver.db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").pluck().all()
      );
      if (!tables.every(table => existing.has(table))) return;
      file.flush();
      const before = allocate(call, "plan");
      let output: string | undefined;
      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        if (output) call({ op: "dispose", id: output });
        call({ op: "dispose", id: before });
      };
      try {
        call({ op: "baseline", id: before, plan: file.id });
      } catch (error) {
        close();
        throw error;
      }
      return {
        finish() {
          if (closed || output || driver.db.inTransaction)
            throw new Error("REPLICA_STORAGE_INVALID");
          file.flush();
          const id = allocate(call, "changes");
          output = id;
          const list = new TextEncoder().encode(JSON.stringify(tables));
          if (list.length > 48 * 1024) throw new Error("REPLICA_STORAGE_INVALID");
          const reply = decode.decode(call({ op: "joinDelta", id, plan: file.id, before }, list));
          const [length, sha256] = reply.split("/");
          const byteLength = Number(length);
          if (
            !Number.isSafeInteger(byteLength) ||
            byteLength < 1 ||
            !sha256 ||
            !/^[a-f0-9]{64}$/.test(sha256)
          )
            throw new Error("REPLICA_STORAGE_DAMAGED");
          const read = readWindow(call, id, () => byteLength, new Uint8Array(512 * 1024));
          return {
            byteLength,
            sha256,
            read(offset, capacity) {
              if (closed) throw new Error("REPLICA_CHANGESET_CLOSED");
              if (
                !Number.isSafeInteger(offset) ||
                offset < 0 ||
                offset > byteLength ||
                !Number.isSafeInteger(capacity) ||
                capacity <= 0
              )
                throw new Error("REPLICA_CHANGESET_INVALID");
              const bytes = new Uint8Array(Math.min(512 * 1024, capacity, byteLength - offset));
              read(bytes, { at: offset });
              return bytes;
            },
          };
        },
        close,
      };
    },
    open(path: string) {
      return new sqlite.oo1.DB(path, "c", name);
    },
    unlink,
    importSnapshot(path: string, expected: { id: string; bytes: number; sha256: string }) {
      const file = new PlanningFile(call);
      files.set(path, file);
      file.import(expected.id, expected.bytes, expected.sha256);
    },
    async importDb(path: string, next: () => Promise<Uint8Array | undefined>) {
      const file = new PlanningFile(call);
      files.set(path, file);
      const buffer = new Uint8Array(512 * 1024);
      let length = 0;
      for (;;) {
        const bytes = await next();
        if (!bytes) break;
        if (length + bytes.length > buffer.length) {
          file.append(buffer.subarray(0, length));
          length = 0;
        }
        buffer.set(bytes, length);
        length += bytes.length;
      }
      if (length) file.append(buffer.subarray(0, length));
      file.flush();
      file.transfer(18, Uint8Array.of(1, 1), true);
    },
    async close() {
      if (handles.size) throw new Error("REPLICA_STORAGE_BUSY");
      for (const path of files.keys()) unlink(path);
      capi.sqlite3_vfs_unregister(vfs);
      io.dispose();
      vfs.dispose();
    },
  };
}

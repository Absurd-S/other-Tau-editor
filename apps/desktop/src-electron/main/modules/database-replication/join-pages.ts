import fs from "node:fs/promises";
import path from "node:path";
import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
import type { ReplicaJoinPageCache } from "@tau/database-replication/rollup-join";

export function desktopReplicaJoinPages(
  pageDirectory: string,
  budget?: number
): ReplicaJoinPageCache & { clear(): Promise<void> } {
  const marker = path.join(pageDirectory, ".tau-replica-join-pages-v1");
  const retained = new Set<string>();
  const owned = async () =>
    (await fs.lstat(pageDirectory)).isDirectory() && (await fs.lstat(marker)).isFile();
  let initializing: Promise<boolean> | undefined;
  const initialize = async () => {
    try {
      await fs.mkdir(pageDirectory, { mode: 0o700 });
      await fs.writeFile(marker, "", { flag: "wx", mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    return owned();
  };
  const ensure = async () => {
    // 并发预取必须等所有权标记落盘，避免首批分片丢失。
    initializing ??= initialize().finally(() => {
      initializing = undefined;
    });
    return initializing;
  };
  const write = async (hash: string, bytes: Uint8Array) => {
    const temporary = path.join(pageDirectory, randomUUID() + ".part");
    try {
      await fs.writeFile(temporary, bytes, { flag: "wx", mode: 0o600 });
      await fs.rename(temporary, path.join(pageDirectory, hash));
    } finally {
      await fs.rm(temporary, { force: true });
    }
  };
  return {
    async read(hash, limit) {
      if (!(await owned())) return;
      const handle = await fs.open(
        path.join(pageDirectory, hash),
        constants.O_RDONLY | constants.O_NOFOLLOW
      );
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > limit) return;
        const bytes = await handle.readFile();
        if (budget !== undefined) retained.add(hash);
        return bytes;
      } finally {
        await handle.close();
      }
    },
    write:
      budget === undefined
        ? async (hash, bytes) => {
            if (await ensure()) await write(hash, bytes);
          }
        : boundedWrites(pageDirectory, budget, ensure, write, retained),
    async clear() {
      if (await owned()) {
        for (const name of await fs.readdir(pageDirectory))
          if (/^(?:[a-f0-9]{64}|[a-f0-9-]{36}\.part)$/.test(name))
            await fs.unlink(path.join(pageDirectory, name));
        await fs.unlink(marker);
        await fs.rmdir(pageDirectory).catch(error => {
          if ((error as NodeJS.ErrnoException).code !== "ENOTEMPTY") throw error;
        });
      }
    },
  };
}

// 桌面整理独占目录。同批缺页可并行读取，写入和腾挪容量须串行。
function boundedWrites(
  directory: string,
  budget: number,
  initialize: () => Promise<boolean>,
  write: ReplicaJoinPageCache["write"],
  retained: Set<string>
): ReplicaJoinPageCache["write"] {
  let queue = Promise.resolve();
  let inventory: Map<string, number> | undefined;
  let eviction: string[] = [];
  let used = 0;
  return (hash, bytes) => {
    const pending = queue.then(async () => {
      if (bytes.length > budget || !(await initialize())) return;
      if (!inventory) {
        const files = [];
        for (const name of await fs.readdir(directory)) {
          if (/^[a-f0-9-]{36}\.part$/.test(name)) {
            await fs.unlink(path.join(directory, name));
            continue;
          }
          if (!/^[a-f0-9]{64}$/.test(name)) continue;
          const stat = await fs.lstat(path.join(directory, name));
          if (stat.isFile()) files.push({ name, size: stat.size, time: stat.mtimeMs });
        }
        inventory = new Map(files.map(f => [f.name, f.size]));
        eviction = files.sort((a, b) => b.time - a.time).map(f => f.name);
        used = files.reduce((total, f) => total + f.size, 0);
      }
      // 大于预算的归档按顺序扫描，淘汰本轮刚用过的页会让下一轮再次全部未命中。
      while (used + bytes.length > budget || (!inventory.has(hash) && inventory.size >= 4096)) {
        const name = inventory.has(hash) ? hash : eviction.pop();
        if (!name) return;
        if (retained.has(name) && name !== hash) continue;
        const size = inventory.get(name);
        if (size === undefined) continue;
        await fs.unlink(path.join(directory, name));
        inventory.delete(name);
        used -= size;
      }
      await write(hash, bytes);
      used += bytes.length - (inventory.get(hash) ?? 0);
      inventory.set(hash, bytes.length);
      retained.add(hash);
    });
    queue = pending.catch(() => {
      inventory = undefined;
    });
    return pending;
  };
}

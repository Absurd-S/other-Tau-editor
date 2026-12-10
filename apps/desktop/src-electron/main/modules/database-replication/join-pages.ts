import fs from "node:fs/promises";
import path from "node:path";
import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
import type { ReplicaJoinPageCache } from "@tau/database-replication/rollup-join";

export function desktopReplicaJoinPages(
  pageDirectory: string
): ReplicaJoinPageCache & { clear(): Promise<void> } {
  const marker = path.join(pageDirectory, ".tau-replica-join-pages-v1");
  const owned = async () =>
    (await fs.lstat(pageDirectory)).isDirectory() && (await fs.lstat(marker)).isFile();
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
        return await handle.readFile();
      } finally {
        await handle.close();
      }
    },
    async write(hash, bytes) {
      try {
        await fs.mkdir(pageDirectory, { mode: 0o700 });
        await fs.writeFile(marker, "", { flag: "wx", mode: 0o600 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      if (!(await owned())) return;
      const temporary = path.join(pageDirectory, randomUUID() + ".part");
      try {
        await fs.writeFile(temporary, bytes, { flag: "wx", mode: 0o600 });
        await fs.rename(temporary, path.join(pageDirectory, hash));
      } finally {
        await fs.rm(temporary, { force: true });
      }
    },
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

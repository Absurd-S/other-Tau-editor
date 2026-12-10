import { openMobileJoinPages } from "../../src/services/replica-changeset-transfer";
import { cachedReplicaJoinRead } from "@tau/database-replication/rollup-join";
import { bytesHash } from "@tau/database-replication/transport";

self.onmessage = async event => {
  try {
    const { generation, resume } = event.data as { generation: string; resume: boolean };
    const cache = await openMobileJoinPages({
      database: "isolated.db",
      configuration: {
        generation,
        sourceId: "cache-test",
        epoch: "epoch",
        actor: "test",
        profileHash: "a".repeat(64),
        tables: [],
      },
    });
    const pages = [Uint8Array.of(0, 128, 255), Uint8Array.of(1, 0, 2), Uint8Array.of(3, 0, 4)];
    const hashes = pages.map(bytesHash);
    const names = hashes.map(hash => `fixture/checkpoint-parts/${hash}.bin`);
    const reads: number[] = [];
    const fetch = async (name: string) => {
      const index = names.indexOf(name);
      if (index < 0) throw new Error("unexpected page");
      reads.push(index);
      return pages[index];
    };
    const read = cachedReplicaJoinRead(fetch, cache);
    if (!resume) {
      await read(names[0]!);
      await read(names[1]!);
      self.postMessage({ seeded: true, reads });
      return;
    }
    const corrupt = pages[0]!.slice();
    corrupt[1]! ^= 1;
    await cache.write(hashes[0]!, corrupt);
    const actual = [];
    for (const name of names) actual.push(Array.from((await read(name))!));
    await cache.clear();
    let removed = false;
    try {
      await cache.read(hashes[1]!, 1024);
    } catch (error) {
      removed = error instanceof DOMException && error.name === "NotFoundError";
    }
    self.postMessage({ actual, reads, removed });
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : String(error) });
  }
};

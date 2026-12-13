// @vitest-environment node
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { auditMainReplicationCatalog } from "@tau/db-schema/main-replication";
import { mainReplicaStoreOptions } from "@tau/database-replication/main/storage";
import { ReplicaStore } from "@tau/database-replication/store";
import { desktopReplicaCodecs } from "../../main/modules/database-replication/codecs";
import { contentReplicaProjection } from "../../main/modules/database-replication/content-projection";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { vi } from "vitest";
vi.mock("electron");
import { it, expect } from "vitest";
import Database from "better-sqlite3";
import { statSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { readDocumentState } from "@tau/collaboration";
import { compactLocalReplica, readPacket } from "@tau/database-replication/local-compaction";
import { initializeReplicaMetadata } from "@tau/database-replication/metadata-maintenance";
import { readReplicaFramePage } from "@tau/database-replication/frame-pages";

async function frames(db: Database.Database) {
  let cursor: string | undefined;
  const hashes: string[] = [];
  for (;;) {
    const page = await readReplicaFramePage(
      async sql => db.prepare(sql).all() as Record<string, unknown>[],
      cursor
    );
    for (const frame of page.frames) hashes.push(createHash("sha256").update(frame).digest("hex"));
    if (!page.hasMore) return hashes;
    cursor = page.cursor;
  }
}

const source = process.env.TAU_COMPACTION_SOURCE;
it.runIf(source)(
  "隔离副本压缩前后原件、身份与分页发件完全一致",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "tau-size-"));
    const input = new Database(source!, { readonly: true, fileMustExist: true });
    const path = join(dir, "copy.db");
    let db: Database.Database | undefined;
    try {
      const candidate = process.env.TAU_COMPACTION_NATIVE;
      const baseline = candidate
        ? new Database(candidate, { readonly: true, fileMustExist: true })
        : input;
      try {
        await baseline.backup(path);
      } finally {
        if (baseline !== input) baseline.close();
      }
      db = new Database(path);
      const before = statSync(path).size;
      initializeReplicaMetadata(db);
      const started = performance.now();
      let batches = 0;
      for (;;) {
        const result = compactLocalReplica(db);
        if (result === "idle") {
          db.close();
          db = new Database(path);
          expect(compactLocalReplica(db)).toBe("idle");
          let reclaimed = 0;
          while (true) {
            const result = compactLocalReplica(db, true);
            if (result === "done") break;
            if (result !== "reclaim" || ++reclaimed > 50000) throw new Error("增量回收未推进");
            if (reclaimed % 100 === 1) {
              db.close();
              db = new Database(path);
            }
          }
          expect(db.pragma("auto_vacuum", { simple: true })).toBe(2);
          console.info({ reclaimed });
          break;
        }
        if (result === "done") break;
        if (result !== "more" || ++batches > 50000) throw new Error("后台压缩未推进");
        if (batches % 100 === 1) {
          db.close();
          db = new Database(path);
        }
      }
      const elapsedMs = performance.now() - started;
      console.info({ before, batches, elapsedMs });
      db.close();
      db = new Database(path);
      expect(compactLocalReplica(db)).toBe("done");
      expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
      expect(db.pragma("foreign_key_check")).toEqual([]);
      db.prepare("ATTACH DATABASE ? AS old").run(source);
      for (const table of [
        "replica_identity",
        "replica_rows",
        "replica_applications",
        "replica_outbox",
      ]) {
        for (const [a, b] of [
          ["main", "old"],
          ["old", "main"],
        ])
          expect(
            db
              .prepare(`SELECT * FROM ${a}.${table} EXCEPT SELECT * FROM ${b}.${table} LIMIT 1`)
              .get() === undefined
          ).toBe(true);
      }
      for (const [table, id, column] of [
        ["replica_events", "id", "payload"],
        ["replica_inbox", "encoding_id", "payload"],
        ["content_document_states", "content_id", "state"],
      ]) {
        let count = 0;
        for (const row of db
          .prepare(
            `SELECT a.${column} AS stored,b.${column} AS original FROM main.${table} a JOIN old.${table} b USING(${id})`
          )
          .iterate() as Iterable<{ stored: Buffer; original: Buffer }>) {
          const bytes =
            column === "state" ? readDocumentState(row.stored) : readPacket(db, row.stored);
          if (!row.original.equals(bytes)) throw new Error("原件不一致");
          count++;
        }
        for (const schema of ["main", "old"])
          expect(db.prepare(`SELECT count(*) FROM ${schema}.${table}`).pluck().get()).toBe(count);
        console.info({ table, count });
      }
      const after = await frames(db);
      expect(after).toEqual(await frames(input));
      console.info({ frames: after.length, after: statSync(path).size });
      db.exec("DETACH DATABASE old");
      const driver = new ReplicaDriver({}, db);
      const audit = auditMainReplicationCatalog(readReplicationCatalog(db));
      expect(audit.issues).toEqual([]);
      const config = db
        .prepare("SELECT source_id AS source,epoch,actor_id AS actor FROM replica_state")
        .get() as { source: string; epoch: string; actor: string };
      const store = await ReplicaStore.open(
        driver,
        config,
        audit.policies,
        undefined,
        undefined,
        desktopReplicaCodecs,
        {
          ...mainReplicaStoreOptions(audit.policies, { content: contentReplicaProjection }),
          initialization: "resume",
        }
      );
      try {
        store.reconcile();
        expect(await frames(db)).toEqual(after);
        const packed = db
          .prepare(
            "SELECT count(*) FROM content_document_states WHERE substr(state,1,10)=x'ffffffffffffffffffff'"
          )
          .pluck()
          .get();
        console.info({ packedAfterReplay: Number(packed) });
      } finally {
        store.close({ keepDatabase: true });
      }
    } finally {
      db?.close();
      input.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
  180000
);

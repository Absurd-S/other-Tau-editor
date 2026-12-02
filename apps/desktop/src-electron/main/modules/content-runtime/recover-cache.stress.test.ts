// @vitest-environment node
import Database from "better-sqlite3";
import * as Y from "yjs";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { CollaborationSession } from "@tau/collaboration";
import { CollaborationLocalStore } from "../collaboration/local-store";
import { ContentLocalState } from "../collaboration/content-local-state";
import { NodeSessionUpdates } from "../collaboration/node-session-updates";
import type { RuntimeSession } from "../collaboration/types";
import { SqliteNodeSessionJournal } from "./sqlite-node-session-journal";
import { recoverArchivedCache } from "./recover-cache";

afterEach(() => vi.restoreAllMocks());

it.runIf(Boolean(process.env.TAU_CACHE_ADOPTION_ROOT))(
  "真实缓存原件经过事务失败丢确认与进程退出仍可自动接回原文档",
  async () => {
    const root = process.env.TAU_CACHE_ADOPTION_ROOT;
    if (!root) throw new Error("missing adoption root");
    const mode = process.env.TAU_CACHE_ADOPTION_MODE ?? "run";
    let sessions = 0;
    for (const label of ["local", "shared"])
      for (const scenario of ["desktop", "mobile", "crash-desktop", "crash-mobile"]) {
        if (process.env.TAU_CACHE_ADOPTION_LABEL && process.env.TAU_CACHE_ADOPTION_LABEL !== label)
          continue;
        if (
          process.env.TAU_CACHE_ADOPTION_SCENARIO &&
          process.env.TAU_CACHE_ADOPTION_SCENARIO !== scenario
        )
          continue;
        const directory = join(root, label, scenario);
        const source = new Database(join(directory, "input.db"), { readonly: true });
        const store = new CollaborationLocalStore(directory);
        try {
          const sources = source
            .prepare("SELECT id,metadata,state,state_hash FROM sessions ORDER BY id")
            .all() as { id: string; metadata: string; state: Buffer; state_hash: string }[];
          expect(sources.length).toBeGreaterThan(0);
          for (const entry of sources) {
            expect(createHash("sha256").update(entry.state).digest("hex")).toBe(entry.state_hash);
            const info = {
              ...JSON.parse(entry.metadata),
              status: "active",
              frozen: false,
              leaving: false,
            } as CollaborationSession;
            const existing = store.db.prepare("SELECT id FROM sessions WHERE id=?").get(info.id);
            const doc = existing ? store.load(info.id).doc : new Y.Doc({ gc: false });
            if (!existing) {
              Y.applyUpdate(doc, entry.state);
              store.create(info, doc);
            }
            const session = { info, doc } as RuntimeSession;
            const journal = new SqliteNodeSessionJournal(store),
              commit = journal.commitUpdate.bind(journal);
            const updates = new NodeSessionUpdates(journal, new ContentLocalState(store.db));
            const before = Y.encodeStateAsUpdate(doc);
            try {
              if (mode === "crash-before-commit") {
                store.db.function("kill_adoption", () => {
                  writeFileSync(
                    join(directory, "writer-killed.json"),
                    JSON.stringify({ phase: mode, pid: process.pid })
                  );
                  process.kill(process.pid, "SIGKILL");
                  return 0;
                });
                store.db.exec(
                  "CREATE TEMP TRIGGER kill_adoption BEFORE INSERT ON cache_recovery_adoption_materials BEGIN SELECT kill_adoption(); END;"
                );
              } else if (mode === "crash-after-commit") {
                vi.spyOn(journal, "commitUpdate").mockImplementationOnce((...args) => {
                  commit(...args);
                  writeFileSync(
                    join(directory, "writer-killed.json"),
                    JSON.stringify({ phase: mode, pid: process.pid })
                  );
                  process.kill(process.pid, "SIGKILL");
                });
              } else if (mode === "run") {
                store.db.pragma("foreign_keys=ON");
                store.db
                  .exec(`CREATE TABLE IF NOT EXISTS cache_recovery_fault_parent(id TEXT PRIMARY KEY);
                CREATE TABLE IF NOT EXISTS cache_recovery_fault_child(id TEXT REFERENCES cache_recovery_fault_parent(id) DEFERRABLE INITIALLY DEFERRED);
                CREATE TEMP TRIGGER fail_recovery_commit AFTER INSERT ON cache_recovery_adoption_materials BEGIN INSERT INTO cache_recovery_fault_child VALUES('missing'); END;`);
                await store.db.backup(join(directory, `before-${sessions}.db`));
                await expect(
                  recoverArchivedCache(store, updates, session, () => undefined)
                ).rejects.toThrow(/FOREIGN KEY/);
                expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
                await store.db.backup(join(directory, `failed-${sessions}.db`));
                store.db.exec("DROP TRIGGER fail_recovery_commit");
                vi.spyOn(journal, "commitUpdate").mockImplementationOnce((...args) => {
                  commit(...args);
                  throw new Error("lost recovery ack");
                });
                await expect(
                  recoverArchivedCache(store, updates, session, () => undefined)
                ).rejects.toThrow("lost recovery ack");
                expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
              }
              await recoverArchivedCache(store, updates, session, () => undefined);
              expect(session.doc).toBe(doc);
              const updatesBefore = store.db
                .prepare("SELECT id,hash FROM updates WHERE document_id=? ORDER BY id")
                .all(info.id);
              await recoverArchivedCache(store, updates, session, () => undefined);
              expect(
                store.db
                  .prepare("SELECT id,hash FROM updates WHERE document_id=? ORDER BY id")
                  .all(info.id)
              ).toEqual(updatesBefore);
              const loaded = store.load(info.id);
              try {
                expect(Buffer.from(Y.encodeStateAsUpdate(loaded.doc))).toEqual(
                  Buffer.from(Y.encodeStateAsUpdate(doc))
                );
              } finally {
                loaded.doc.destroy();
              }
              sessions++;
            } finally {
              doc.destroy();
            }
          }
        } finally {
          source.close();
          store.db.close();
        }
      }
    expect(sessions).toBeGreaterThan(0);
    writeFileSync(join(root, `adoption-${mode}-report.json`), JSON.stringify({ sessions, mode }));
  },
  120_000
);

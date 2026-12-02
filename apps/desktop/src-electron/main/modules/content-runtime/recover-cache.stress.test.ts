// @vitest-environment node
import Database from "better-sqlite3";
import * as Y from "yjs";
import { createHash } from "node:crypto";
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { indexCacheRecoveryPage, type CollaborationSession } from "@tau/collaboration";
import { SqliteCacheRecovery } from "../collaboration/cache-recovery-store";
import { CollaborationLocalStore } from "../collaboration/local-store";
import { ContentLocalState } from "../collaboration/content-local-state";
import { NodeSessionUpdates } from "../collaboration/node-session-updates";
import type { RuntimeSession } from "../collaboration/types";
import { SqliteNodeSessionJournal } from "./sqlite-node-session-journal";
import { recoverArchivedCache } from "./recover-cache";
import { recoverContentDrafts } from "./recovery";
import { promoteCacheDrafts } from "./promote-cache-drafts";

afterEach(() => vi.restoreAllMocks());

it.runIf(Boolean(process.env.TAU_CACHE_DISCOVERY_OUTPUT))(
  "真实缓存原行按页建立桌面来源索引，冷重开不再读取已索引的原字节",
  async () => {
    const root = process.env.TAU_CACHE_DISCOVERY_OUTPUT;
    if (!root) throw new Error("missing discovery root");
    const directory = join(root, "real", "desktop");
    const report = [];
    for (const name of readdirSync(directory, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)) {
      let store = new CollaborationLocalStore(join(directory, name));
      try {
        const port = new SqliteCacheRecovery(store.db);
        let after = "",
          pages = 0;
        while (process.env.TAU_CACHE_DISCOVERY_COLD !== "1") {
          const page = await indexCacheRecoveryPage(port, after, 1, () => undefined);
          pages++;
          after = page.after;
          if (!page.hasMore) break;
        }
        const rows = store.db
          .prepare("SELECT * FROM cache_recovery_sources ORDER BY record_id")
          .all();
        expect(rows.length).toBeGreaterThan(0);
        store.db.close();
        store = new CollaborationLocalStore(join(directory, name));
        const reopened = new SqliteCacheRecovery(store.db),
          parts = vi.spyOn(reopened, "parts");
        await indexCacheRecoveryPage(reopened, "", 4, () => undefined);
        expect(parts).not.toHaveBeenCalled();
        report.push({ case: name, pages, sources: rows.length });
      } finally {
        store.db.close();
      }
    }
    expect(report.length).toBeGreaterThan(0);
    writeFileSync(
      join(
        directory,
        process.env.TAU_CACHE_DISCOVERY_COLD === "1" ? "cold-report.json" : "report.json"
      ),
      JSON.stringify(report, null, 2)
    );
  },
  120_000
);

it.runIf(Boolean(process.env.TAU_CACHE_PROMOTION_PARITY))(
  "原生与桌面识别同一份旧草稿的原字节指纹，跨宿主重开不重复交接",
  async () => {
    const root = process.env.TAU_CACHE_PROMOTION_PARITY;
    if (!root) throw new Error("missing parity root");
    for (const kind of ["native", "desktop"]) {
      const store = new CollaborationLocalStore(join(root, kind));
      try {
        const entries = store.list();
        expect(entries.length).toBeGreaterThan(0);
        for (const info of entries) {
          if (kind === "native") {
            const records = store.db
              .prepare(
                "SELECT record_id,part_index,data FROM recovery_record_parts ORDER BY record_id,part_index"
              )
              .all();
            expect(records.length).toBeGreaterThan(0);
            expect(promoteCacheDrafts(store, info, () => undefined)).toBeUndefined();
            expect(
              store.db
                .prepare(
                  "SELECT record_id,part_index,data FROM recovery_record_parts ORDER BY record_id,part_index"
                )
                .all()
            ).toEqual(records);
          } else expect(typeof promoteCacheDrafts(store, info, () => undefined)).toBe("string");
        }
      } finally {
        store.db.close();
      }
    }
  }
);

it.runIf(Boolean(process.env.TAU_CACHE_DRAFT_PROMOTION_ROOT))(
  "真实活动缓存的旧草稿交接在提交失败丢确认和实际退出后保持原件",
  async () => {
    const root = process.env.TAU_CACHE_DRAFT_PROMOTION_ROOT;
    if (!root) throw new Error("missing promotion root");
    const mode = process.env.TAU_CACHE_DRAFT_PROMOTION_MODE ?? "run";
    let total = 0;
    for (const folder of readdirSync(root, { withFileTypes: true }).filter(value =>
      value.isDirectory()
    )) {
      if (
        process.env.TAU_CACHE_DRAFT_PROMOTION_CASE &&
        process.env.TAU_CACHE_DRAFT_PROMOTION_CASE !== folder.name
      )
        continue;
      const directory = join(root, folder.name),
        store = new CollaborationLocalStore(directory);
      if (process.env.TAU_CACHE_DRAFT_PROMOTION_JOURNAL)
        store.db.pragma(
          `journal_mode=${process.env.TAU_CACHE_DRAFT_PROMOTION_JOURNAL === "DELETE" ? "DELETE" : "WAL"}`
        );
      let sessions = 0;
      try {
        const entries = store.list();
        expect(entries.length).toBeGreaterThan(0);
        for (const saved of entries) {
          const loaded = store.load(saved.id),
            info = { ...saved, frozen: false, leaving: false, status: "active" as const },
            session = { info, doc: loaded.doc } as RuntimeSession;
          const journal = new SqliteNodeSessionJournal(store),
            updates = new NodeSessionUpdates(journal, new ContentLocalState(store.db));
          const recover = () => recoverContentDrafts(store, session, updates, () => true);
          try {
            if (mode === "crash-before") {
              store.db.function("kill_promotion", () => {
                writeFileSync(
                  join(directory, "writer-killed.json"),
                  JSON.stringify({ phase: mode, pid: process.pid })
                );
                process.kill(process.pid, "SIGKILL");
                return 0;
              });
              store.db.exec(
                "CREATE TEMP TRIGGER kill_promotion AFTER INSERT ON cache_recovery_drafts BEGIN SELECT kill_promotion();END;"
              );
            } else if (mode === "crash-after") {
              promoteCacheDrafts(store, info, () => undefined);
              writeFileSync(
                join(directory, "writer-killed.json"),
                JSON.stringify({ phase: mode, pid: process.pid })
              );
              process.kill(process.pid, "SIGKILL");
            } else if (mode === "run") {
              store.db.pragma("foreign_keys=ON");
              store.db.exec(
                "CREATE TABLE IF NOT EXISTS cache_recovery_fault_parent(id TEXT PRIMARY KEY);CREATE TABLE IF NOT EXISTS cache_recovery_fault_child(id TEXT REFERENCES cache_recovery_fault_parent(id) DEFERRABLE INITIALLY DEFERRED);CREATE TEMP TRIGGER fail_promotion AFTER INSERT ON cache_recovery_drafts BEGIN INSERT INTO cache_recovery_fault_child VALUES('missing');END;"
              );
              await store.db.backup(join(directory, `before-${sessions}.db`));
              const before = Y.encodeStateAsUpdate(loaded.doc);
              await expect(recover()).rejects.toThrow("FOREIGN KEY");
              expect(Y.encodeStateAsUpdate(loaded.doc)).toEqual(before);
              await store.db.backup(join(directory, `failed-${sessions}.db`));
              store.db.exec("DROP TRIGGER fail_promotion");
              const receipt = journal.commitReceipt.bind(journal),
                commit = journal.commitUpdate.bind(journal);
              let lost = true;
              const lose = () => {
                if (lost) {
                  lost = false;
                  throw new Error("lost promotion acknowledgement");
                }
              };
              vi.spyOn(journal, "commitReceipt").mockImplementation(write => {
                receipt(write);
                lose();
              });
              vi.spyOn(journal, "commitUpdate").mockImplementation((...args) => {
                commit(...args);
                lose();
              });
              await expect(recover()).rejects.toThrow("lost promotion acknowledgement");
            }
            await recover();
            const original = store.db
              .prepare("SELECT id,part_count FROM recovery_records ORDER BY id")
              .all();
            expect(original.length).toBeGreaterThan(0);
            await recover();
            expect(
              store.db.prepare("SELECT id,part_count FROM recovery_records ORDER BY id").all()
            ).toEqual(original);
            const restored = store.load(info.id);
            try {
              expect(Y.encodeStateAsUpdate(restored.doc)).toEqual(
                Y.encodeStateAsUpdate(loaded.doc)
              );
            } finally {
              restored.doc.destroy();
            }
            sessions++;
            total++;
          } finally {
            loaded.doc.destroy();
          }
        }
        await store.db.backup(join(directory, "reopened.db"));
        writeFileSync(
          join(directory, `promotion-${mode}-report.json`),
          JSON.stringify({ sessions, mode })
        );
      } finally {
        store.db.close();
      }
    }
    expect(total).toBeGreaterThan(0);
  },
  120_000
);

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

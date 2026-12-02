// @vitest-environment node
import { expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { join, resolve } from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import * as Y from "yjs";
import { base64ToBytes, bytesToBase64, readDocumentIdentity } from "@tau/collaboration";
import type { CachedContentSession } from "../tauri";
import { recoverNativeCache } from "../cache-recovery";
import { nativeCachePort } from "./cache-recovery.native-ports";

const io = vi.hoisted(() => ({
  port: undefined as ReturnType<typeof nativeCachePort> | undefined,
  loseAck: false,
  crashAfter: false,
}));
vi.mock("../tauri", () => ({
  collabCacheRecoveryRead: async (payload: Record<string, unknown>) => {
    if (!io.port) throw new Error("missing native port");
    return io.port.request({ action: "read", payload });
  },
  collabReadCache: async (id: string) => {
    if (!io.port) throw new Error("missing native port");
    return io.port.request({ action: "cache", id });
  },
  collabAdoptCache: async (write: unknown, adoption: unknown) => {
    if (!io.port) throw new Error("missing native port");
    const value = await io.port.request({
      action: "adopt",
      payload: { write, adoption },
      crashAfter: io.crashAfter,
    });
    if (io.loseAck) {
      io.loseAck = false;
      throw new Error("native lost acknowledgement");
    }
    return value;
  },
}));
const literal = (value: unknown) => "'" + String(value).replaceAll("'", "''") + "'";
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
it.runIf(
  Boolean(process.env.TAU_NATIVE_CACHE_RECOVERY_BIN && process.env.TAU_CACHE_NATIVE_FIXTURE)
)(
  "真实缓存原行通过移动原生字节回执端口在COMMIT失败丢确认崩溃后重新接纳",
  async () => {
    const root = process.env.TAU_CACHE_NATIVE_FIXTURE;
    if (!root) throw new Error("missing fixture");
    const mode = process.env.TAU_CACHE_NATIVE_MODE ?? "run";
    let sessions = 0;
    for (const label of ["local", "shared"])
      for (const scenario of ["desktop", "mobile", "crash-desktop", "crash-mobile"]) {
        if (process.env.TAU_CACHE_NATIVE_LABEL && process.env.TAU_CACHE_NATIVE_LABEL !== label)
          continue;
        if (
          process.env.TAU_CACHE_NATIVE_SCENARIO &&
          process.env.TAU_CACHE_NATIVE_SCENARIO !== scenario
        )
          continue;
        const directory = join(root, label, scenario),
          source = new DatabaseSync(join(directory, "input.db"), { readOnly: true }),
          port = nativeCachePort(directory);
        io.port = port;
        try {
          await port.request({
            action: "mainSQL",
            sql:
              readFileSync(resolve("../../packages/db-schema/schema/main.sql"), "utf8") +
              "\nINSERT OR REPLACE INTO schema_meta VALUES('local_generation','native-recovery',1);",
          });
          if (process.env.TAU_CACHE_NATIVE_JOURNAL)
            await port.request({
              action: "sql",
              sql: `PRAGMA journal_mode=${process.env.TAU_CACHE_NATIVE_JOURNAL === "DELETE" ? "DELETE" : "WAL"}`,
            });
          const entries = source
            .prepare("SELECT id,metadata,state,state_hash FROM sessions ORDER BY id")
            .all() as unknown as {
            id: string;
            metadata: string;
            state: Uint8Array;
            state_hash: string;
          }[];
          expect(entries.length).toBeGreaterThan(0);
          for (const entry of entries) {
            expect(hash(entry.state)).toBe(entry.state_hash);
            const original = JSON.parse(entry.metadata) as CachedContentSession;
            if (!original.source?.librarySourceId || !original.source.contentDocumentId)
              throw new Error("real source identity missing");
            const doc = new Y.Doc({ gc: false });
            Y.applyUpdate(doc, entry.state);
            const identity = readDocumentIdentity(doc);
            const metadata: CachedContentSession = {
              ...original,
              id: `local:${original.source.librarySourceId}:${original.source.contentDocumentId}:native-recovery`,
              status: "active",
              role: "owner",
              frozen: false,
              leaving: false,
              baselineId: identity.baselineId,
              epoch: identity.epoch,
              source: {
                ...original.source,
                databaseName: "isolated",
                generation: "native-recovery",
              },
            };
            const cached = await port.request<{
              state: string;
              updates: string[];
              revision: string;
            } | null>({ action: "cache", id: metadata.id });
            if (cached) {
              Y.applyUpdate(doc, base64ToBytes(cached.state));
              for (const update of cached.updates) Y.applyUpdate(doc, base64ToBytes(update));
            } else
              await port.request({
                action: "snapshot",
                payload: {
                  documentId: metadata.id,
                  metadata,
                  state: bytesToBase64(entry.state),
                  resources: [],
                  references: [],
                },
              });
            if (!metadata.source) throw new Error("current source missing");
            const sourceId = metadata.source.librarySourceId,
              documentId = metadata.source.contentDocumentId,
              contentId = metadata.source.contentId,
              birth = metadata.source.contentCreatedAt;
            await port.request({
              action: "mainSQL",
              sql: `DELETE FROM content_documents;DELETE FROM contents;DELETE FROM library_identity;
            INSERT INTO library_identity VALUES(1,${literal(sourceId)},'isolated-base',NULL,1);
            INSERT INTO contents(id,create_time,update_time,content)VALUES(${contentId},${birth},${birth},'[]');
            INSERT INTO content_documents(content_id,document_id,format_version,contract_ids,revision)VALUES(${contentId},${literal(documentId)},2,'[]','isolated');`,
            });
            const before = Y.encodeStateAsUpdate(doc);
            const restore = () =>
              recoverNativeCache({
                doc,
                metadata,
                paths: new Map(Object.entries(metadata.resourcePaths ?? {})),
                origin: "native-recovery",
                check: () => undefined,
              });
            try {
              if (mode === "crash-before" || mode === "crash-after") {
                if (mode === "crash-before") await port.request({ action: "crashBefore" });
                else io.crashAfter = true;
                await expect(restore()).rejects.toThrow("native cache stopped");
                expect((await port.closed).code).toBe(mode === "crash-before" ? 89 : 88);
                return;
              }
              if (mode === "run") {
                await port.request({
                  action: "sql",
                  sql: "PRAGMA foreign_keys=ON;CREATE TABLE IF NOT EXISTS cache_recovery_fault_parent(id TEXT PRIMARY KEY);CREATE TABLE IF NOT EXISTS cache_recovery_fault_child(id TEXT REFERENCES cache_recovery_fault_parent(id) DEFERRABLE INITIALLY DEFERRED);CREATE TEMP TRIGGER fail_native_adoption AFTER INSERT ON cache_recovery_adoption_materials BEGIN INSERT INTO cache_recovery_fault_child VALUES('missing');END;",
                });
                await port.request({
                  action: "backup",
                  path: join(directory, `before-${sessions}.db`),
                });
                await expect(restore()).rejects.toThrow("FOREIGN KEY");
                expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
                await port.request({
                  action: "backup",
                  path: join(directory, `failed-${sessions}.db`),
                });
                await port.request({ action: "sql", sql: "DROP TRIGGER fail_native_adoption" });
                io.loseAck = true;
                await expect(restore()).rejects.toThrow("native lost acknowledgement");
                expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
              }
              await restore();
              const first = hash(Y.encodeStateAsUpdate(doc));
              await restore();
              expect(hash(Y.encodeStateAsUpdate(doc))).toBe(first);
              const loaded = await port.request<{ state: string; updates: string[] }>({
                  action: "cache",
                  id: metadata.id,
                }),
                check = new Y.Doc({ gc: false });
              try {
                Y.applyUpdate(check, base64ToBytes(loaded.state));
                for (const update of loaded.updates) Y.applyUpdate(check, base64ToBytes(update));
                expect(hash(Y.encodeStateAsUpdate(check))).toBe(first);
              } finally {
                check.destroy();
              }
              sessions++;
            } finally {
              doc.destroy();
            }
          }
        } finally {
          source.close();
          await port.close();
          io.port = undefined;
          io.crashAfter = false;
        }
      }
    expect(sessions).toBeGreaterThan(0);
    writeFileSync(join(root, `native-${mode}-report.json`), JSON.stringify({ sessions, mode }));
  },
  180_000
);

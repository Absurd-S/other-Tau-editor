// @vitest-environment node
import { it, expect, vi } from "vitest";
import { mkdtempSync, copyFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import * as sqliteVec from "sqlite-vec";
import { ReplicaStore } from "@tau/database-replication/store";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { requireMainReplicationPolicies } from "@tau/db-schema/main-replication";
import { mainReplicaStoreOptions } from "@tau/database-replication/main/storage";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { desktopReplicaCodecs } from "../../main/modules/database-replication/codecs";
import { contentReplicaProjection } from "../../main/modules/database-replication/content-projection";
import { managedReplicaDatabase } from "../../main/modules/database-replication/managed";
import { candidateTestTransport } from "../../main/modules/__tests__/insight-candidate-test-transport";
import KnowledgeMapTable from "../../main/modules/tables/knowledge-map";
import {
  analyzeKnowledge,
  buildContext,
  metaCoverage,
  type TopicInsightsDeps,
} from "../../main/modules/topic-insights";
import {
  SUBTOPIC_SYSTEM_PROMPT,
  TOPIC_SYSTEM_PROMPT,
  GLOBAL_SYSTEM_PROMPT,
} from "../../main/modules/topic-insights-prompt";
vi.mock("electron", () => ({
  app: { getPath: () => process.env.TAU_INSIGHT_FIXTURE },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn() },
}));
vi.mock("../../main/modules/video-note-index-queue", () => ({}));
vi.mock("electron-log", () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
const fixture = process.env.TAU_INSIGHT_FIXTURE;
it.runIf(!!fixture)(
  "两个离线副本使用不同知识地图时重复交换洞察能静默收敛",
  async () => {
    if (!fixture) throw new Error("需要主库和索引库的独立备份目录");
    await new Promise<void>(resolve => setImmediate(resolve));
    const offline = process.env.TAU_INSIGHT_OFFLINE === "1";
    const dir = mkdtempSync(join(tmpdir(), "insight-replay-"));
    const cleanup: (() => void)[] = [];
    const open = async (name: string) => {
      const copy = (kind: string) => {
        const path = join(dir, name + kind + ".db");
        copyFileSync(join(fixture, kind + ".db"), path);
        const db = new Database(path);
        cleanup.push(() => {
          if (db.open) db.close();
        });
        return db;
      };
      const db = copy("main"),
        index = copy("index");
      sqliteVec.load(index);
      const identity = db
        .prepare("SELECT source_id AS source,epoch FROM replica_state WHERE id='main'")
        .get() as { source: string; epoch: string };
      const actor = randomUUID();
      db.prepare("UPDATE replica_state SET actor_id=?,next_sequence=0 WHERE id='main'").run(actor);
      const policies = requireMainReplicationPolicies(readReplicationCatalog(db));
      const store = await ReplicaStore.open(
        new ReplicaDriver({}, db),
        { ...identity, actor },
        policies,
        undefined,
        undefined,
        desktopReplicaCodecs,
        {
          ...mainReplicaStoreOptions(policies, { content: contentReplicaProjection }),
          initialization: "resume",
        }
      );
      cleanup.push(() => store.close());
      const main = managedReplicaDatabase(store);
      await new Promise<void>(resolve => setImmediate(resolve));
      store.reconcile();
      await new Promise<void>(resolve => setImmediate(resolve));
      const map = KnowledgeMapTable.load(index);
      if (!map) throw Error("需要已有知识地图");
      if (name === "Windows") {
        const topics = map.topics.filter(t => t.parent === -1);
        for (const topic of topics) topic.label += " W";
        const nodes = map.nodes.filter(node => node.topic >= 0);
        const shifted = nodes.filter((_, i) => i % 4 === 0);
        const assignments = shifted.map(({ topic, subtopic }) => ({ topic, subtopic })).reverse();
        shifted.forEach((node, i) => Object.assign(node, assignments[i]));
      }
      const count = () =>
        Number(
          main.prepare("SELECT count(*) FROM replica_events WHERE actor=?").pluck().get(actor)
        );
      const digest = () => {
        const hash = createHash("sha256");
        for (const row of main
          .prepare(
            "SELECT hex(row_key),hex(materialized) FROM replica_identity JOIN replica_rows USING(id) WHERE table_name='knowledge_ai_insights' ORDER BY row_key"
          )
          .iterate())
          hash.update(JSON.stringify(row));
        return hash.digest("hex");
      };
      let cursor: string | undefined;
      async function exchange(other?: ReplicaStore) {
        let frames = 0;
        for (;;) {
          const page = await store.framesPage(cursor);
          cursor = page.cursor;
          if (other)
            for (const frame of page.frames) {
              expect(await other.receive(frame)).toBe("known");
              frames++;
            }
          if (!page.hasMore) break;
          await new Promise<void>(resolve => setImmediate(resolve));
        }
        if (other && frames) other.reconcile();
      }
      await exchange();
      return { name, main, index, map, store, count, exchange, digest };
    };
    try {
      const mac = await open("Mac"),
        windows = await open("Windows");
      for (let round = 1; round <= 6; round++) {
        // 先交换四轮，再验证真实的单篇输入变化能唤醒分析且不会来回重算。
        if (round === 5) {
          const ctx = buildContext(mac.main, mac.index, mac.map);
          const member = ctx.topics
            .flatMap(t => t.groups)
            .find(g => g.members.length >= 3)
            ?.members.find(m => ctx.metas.has(m.contentId));
          if (!member) throw Error("需要有元信息的子主题");
          mac.main
            .prepare(
              "UPDATE content_ai_meta SET meta=json_set(meta,'$.summary','对照测试输入变化') WHERE content_id=?"
            )
            .run(member.contentId);
          await mac.exchange(windows.store);
        }
        for (const [peer, remote] of [
          [mac, windows],
          [windows, mac],
        ] as const) {
          const calls = { sub: 0, topic: 0, global: 0 };
          const deps: TopicInsightsDeps = {
            now: () => Date.now(),
            candidates: candidateTestTransport(() => peer.index),
            complete: async ({ system }) => {
              const reply = (value: unknown) => ({ ok: true, text: JSON.stringify(value) });
              if (system === SUBTOPIC_SYSTEM_PROMPT) {
                calls.sub++;
                return reply({ overview: "子主题概述", shift: "", pattern: null, chain: null });
              }
              if (system === TOPIC_SYSTEM_PROMPT) {
                calls.topic++;
                return reply({
                  overview: "主题概述",
                  shift: "",
                  lead: "主题概述",
                  gaps: [],
                  asks: [],
                  pick: [],
                });
              }
              if (system === GLOBAL_SYSTEM_PROMPT) {
                calls.global++;
                return reply({ lead: "全局概述", bridges: [], asked: [], asks: [] });
              }
              throw Error("未知模型请求");
            },
          };
          const ctx = buildContext(peer.main, peer.index, peer.map);
          const before = peer.count();
          const result = await analyzeKnowledge(
            deps,
            ctx,
            { providerId: "deepseek", modelId: "flash" },
            { force: false }
          );
          const events = peer.count() - before;
          console.log(
            "METRIC",
            JSON.stringify({
              round,
              peer: peer.name,
              events,
              calls,
              coverage: metaCoverage(ctx),
              failures: result.failures,
            })
          );
          expect(result.failures).toBe(0);
          expect(metaCoverage(ctx)).toBeGreaterThanOrEqual(0.8);
          if (round === 5 && peer === mac) {
            expect(calls.topic).toBeGreaterThan(0);
            expect(events).toBeGreaterThan(0);
          } else if (round > 1) {
            expect(events).toBe(0);
            expect(calls.sub + calls.topic + calls.global).toBe(0);
          }
          if (offline && round === 1 && peer === mac) continue;
          if (offline && round === 1) await mac.exchange(windows.store);
          await peer.exchange(remote.store);
          expect(remote.store.outcomes().filter(o => o.status !== "applied").length).toBe(0);
          expect(remote.store.outcomes().length).toBe(peer.store.outcomes().length);
          expect(remote.digest()).toBe(peer.digest());
        }
      }
    } finally {
      for (const close of cleanup.reverse()) close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
  600000
);

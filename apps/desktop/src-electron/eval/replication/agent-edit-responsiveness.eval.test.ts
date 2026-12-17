// @vitest-environment node
import {
  host,
  resetAfterEach,
} from "../../main/modules/collaboration/__tests__/manager-node-document.mocks";
import * as Y from "yjs";
import { ContentDocumentStateTable } from "../../main/modules/tables/content-document-state";
import { join } from "node:path";
import { setImmediate as yieldTask } from "node:timers/promises";
import * as editing from "../../main/modules/content-runtime/agent/edit-worker";
import { afterEach, expect, it, vi } from "vitest";
import { captureScopedTextEdit, NodeTree } from "@tau/collaboration";
import { auditMainReplicationCatalog } from "@tau/db-schema/main-replication";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import {
  ReplicaDiagnostics,
  type ReplicaDiagnosticEvent,
} from "@tau/database-replication/diagnostics";
import { ReplicaStore } from "@tau/database-replication/store";
import { ContentDocumentTable } from "../../main/modules/tables/content-document";
import { desktopIncrementalPlanner } from "../../main/modules/database-replication/incremental-plan";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { managedReplicaDatabase } from "../../main/modules/database-replication/managed";
import { desktopReplicaCodecs } from "../../main/modules/database-replication/codecs";
import { desktopMainReplicaStoreOptions } from "../../main/modules/database-replication/main-storage";
import { setup } from "../../main/modules/collaboration/__tests__/manager-node-document.helpers";
import { must } from "../../main/test-support";
import { upgradeWorkers } from "./activation-worker-fixture";

afterEach(resetAfterEach);

it.runIf(process.env.TAU_PERF_BENCH === "1")(
  "大正文逐段直接改在读线程规划，正文与回执一致",
  async ({ onTestFinished }) => {
    const { directory, desktopBackgroundPlan, desktopBackgroundVerification } =
      await upgradeWorkers(onTestFinished);
    const prepare = editing.prepareBackgroundEdit;
    vi.spyOn(editing, "prepareBackgroundEdit").mockImplementation(job =>
      prepare(job, join(directory, "content-edit-worker.js"))
    );
    const control = new AbortController();
    const { signal } = control;
    onTestFinished(() => control.abort());
    const captures: ReplicaDiagnosticEvent[] = [];
    let duringPlan: (() => void) | undefined;
    host.replicaTables.add("content_document_states");
    const count = Number(process.env.TAU_BENCH_PARAGRAPHS ?? 54);
    const paragraphs = Array.from({ length: count }, (_, i) =>
      ("正文" + i + "测试".repeat(Math.ceil(70200 / count))).slice(0, Math.floor(140400 / count))
    );
    const { db, local, sessionRuntime, localId } = await setup(
      false,
      paragraphs,
      undefined,
      async (database, runtime) => {
        const prepared = await runtime.prepareContentPage(
          { db: database, name: "library" },
          { after: 6, limit: 1, prepareResources: true }
        );
        expect(prepared.results).toMatchObject([
          { contentId: 7, status: "prepared", pending: false },
        ]);
        // 独占基准连接直到受管代理就绪，避免准备阶段的空闲回收与开库竞争。
        for (const session of runtime.activeSessions()) runtime.idleClosures.delete(session);
        database.pragma("journal_mode=WAL");
        const { policies } = auditMainReplicationCatalog(readReplicationCatalog(database));
        const source = database.prepare("SELECT source_id FROM library_identity").pluck().get();
        if (typeof source !== "string") throw new Error("缺少资料库身份");
        const configuration = { source, epoch: "epoch", actor: "owner" };
        const planner = desktopIncrementalPlanner(
          policies,
          signal,
          join(directory, "replica-incremental-worker.js")
        );
        const batch = must(planner.batch, "batch planner");
        planner.batch = (...args) => {
          const pending = batch(...args);
          duringPlan?.();
          return pending;
        };
        const store = await ReplicaStore.open(
          new ReplicaDriver({}, database),
          configuration,
          policies,
          undefined,
          undefined,
          desktopReplicaCodecs,
          {
            ...desktopMainReplicaStoreOptions(policies),
            initialization: "create",
            diagnostics: new ReplicaDiagnostics(configuration, event => {
              if (
                event.phase === "capture" &&
                event.action === "transaction" &&
                event.role === "source" &&
                event.tables?.includes("content_document_states")
              )
                captures.push(event);
            }),
            incrementalPlanner: planner,
            backgroundPlan: desktopBackgroundPlan(policies, () => undefined, signal),
            onReconcileNeeded: () => undefined,
            backgroundVerification: desktopBackgroundVerification(
              { getPath: () => directory },
              policies,
              signal
            ),
          }
        );
        await store.prepareOpening(yieldTask);
        await store.warmIncrementalPlanner();
        for (const table of store.profile.tables) host.replicaTables.add(table.name);
        return { database: managedReplicaDatabase(store), dispose: () => store.close() };
      }
    );
    const session = must(sessionRuntime.sessions.get(localId), "active session");
    const tree = new NodeTree(session.doc);
    try {
      const coediting = process.env.TAU_BENCH_COEDIT === "1";
      if (coediting) {
        const focus = Buffer.from(
          Y.encodeRelativePosition(tree.capturePosition("paragraph-" + (count - 1), 1))
        ).toString("base64");
        session.awareness.setLocalState({
          activity: "editing",
          user: { agent: false },
          nodeTreeSelection: { range: { focus } },
        });
        session.doc.getMap("meta").set("bannerBg", "https://example.invalid/cover.png");
        await sessionRuntime.project(session);
      }
      sessionRuntime.startAutoFlush();
      for (let round = 0; round < Number(process.env.TAU_BENCH_ROUNDS ?? 4); round++) {
        captures.length = 0;
        const start = performance.now();
        const gaps: number[] = [];
        let last = start;
        const pulse = () => {
          const now = performance.now();
          gaps.push(now - last);
          last = now;
        };
        const timer = setInterval(pulse, 8);
        try {
          const original = await local.agent.readEditSnapshot(db, 7);
          const text = "前后对照测试修改正文第" + round + "轮的内容";
          const index = round + 1;
          const [item] = local.agent.suggestions.create(db, 7, {
            proposalId: "proposal-" + round,
            conversationKey: "demo",
            mode: "direct",
            baseline: original.identity,
            items: [
              {
                edit: captureScopedTextEdit(tree, "edit", "paragraph-" + index, 0, 2, text),
                beforeText: "正文",
                afterText: text,
              },
            ],
          });
          const result = await local.agent.suggestions.accept(db, 7, [item.id], { typing: true });
          await sessionRuntime.projecting.get(session);
          pulse();
          expect(result[0].status).toBe("accepted");
          clearInterval(timer);
          const ms = last - start;
          gaps.sort((a, b) => a - b);
          const percentile = (p: number) => gaps[Math.ceil(gaps.length * p) - 1];
          expect(ContentDocumentTable.read(db, 7)?.content[index].children?.[0].text).toBe(
            text + paragraphs[index].slice(2)
          );
          const checkpoint = must(ContentDocumentStateTable.read(db, 7), "正文检查点");
          expect(Buffer.compare(checkpoint.state, Y.encodeStateAsUpdate(session.doc))).toBe(0);
          expect(captures.length).toBeGreaterThan(0);
          expect(captures.every(event => event.outcome === "applied")).toBe(true);
          console.log(
            "agent-edit",
            JSON.stringify({
              round,
              coediting,
              ms,
              count,
              gap: percentile(1),
              p95: percentile(0.95),
              p99: percentile(0.99),
              over50: gaps.filter(gap => gap > 50).length,
              transactions: captures.length,
              durationMs: captures.reduce((total, event) => total + (event.durationMs ?? 0), 0),
            })
          );
        } finally {
          clearInterval(timer);
        }
      }
      // 试写已回滚而候选尚未安装时的新输入，不得被旧候选提前确认。
      tree.insertText("paragraph", 0, "先写", {});
      duringPlan = () => {
        duringPlan = undefined;
        expect(db.inTransaction).toBe(false);
        tree.insertText("paragraph", 0, "后写", {});
      };
      await sessionRuntime.project(session);
      expect(session.projectionDirty).toBe(true);
      await sessionRuntime.project(session);
      expect(ContentDocumentTable.read(db, 7)?.content[0].children?.[0].text).toBe(
        "后写先写" + paragraphs[0]
      );
    } finally {
      tree.dispose();
    }
  },
  300000
);

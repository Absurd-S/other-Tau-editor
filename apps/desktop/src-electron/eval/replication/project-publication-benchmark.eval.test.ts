// @vitest-environment node
import { expect, it, vi } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { platform, arch, cpus } from "node:os";
import { setImmediate as yieldTask } from "node:timers/promises";
import { upgradeWorkers } from "./activation-worker-fixture";
import {
  prepareDatabaseCommand,
  executeDatabaseCommand,
} from "../../main/modules/database-command";
import { managedReplicaDatabase } from "../../main/modules/database-replication/managed";
import { canonicalJson, type ReplicaCheckpoint } from "@tau/db-schema/replication";
import Database from "better-sqlite3";
import { createInitialNodeDocument, storeDocumentState } from "@tau/collaboration";
import { prepareContentContract } from "@tau/db-schema/content-contracts";
import { auditMainReplicationCatalog } from "@tau/db-schema/main-replication";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import {
  ReplicaDiagnostics,
  type ReplicaDiagnosticEvent,
} from "@tau/database-replication/diagnostics";
import { ReplicaStore, type ReplicaStoreOptions } from "@tau/database-replication/store";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { desktopReplicaCodecs } from "../../main/modules/database-replication/codecs";
import { desktopMainReplicaStoreOptions } from "../../main/modules/database-replication/main-storage";
import { initializeReplicaMainSchema } from "../../main/modules/main-schema";
import { ContentDocumentStateTable } from "../../main/modules/tables/content-document-state";
import ProjectTable from "../../main/modules/tables/project";
import RandomWalkTable from "../../main/modules/tables/random-walk";

vi.mock("electron");

const configuration = { source: "project-bench", epoch: "epoch", actor: "desktop" };

async function open(
  db: Database.Database,
  options: ReplicaStoreOptions = {},
  checkpoint?: ReplicaCheckpoint
) {
  const { policies } = auditMainReplicationCatalog(readReplicationCatalog(db));
  const identity = checkpoint ? { ...configuration, actor: "receiver" } : configuration;
  return ReplicaStore.open(
    new ReplicaDriver({}, db),
    identity,
    policies,
    checkpoint,
    undefined,
    desktopReplicaCodecs,
    {
      ...desktopMainReplicaStoreOptions(policies),
      initialization: "create",
      ...options,
    }
  );
}

async function projectImage(size: number, extraRows = 0) {
  const db = new Database(":memory:");
  initializeReplicaMainSchema(db, "bench");
  db.prepare("INSERT INTO library_identity VALUES(1,?,'base',NULL,1)").run(configuration.source);
  // 用小行补足反馈中的事实与事件规模，正文形状仍由真实协作文档提供。
  if (extraRows) {
    const insert = db.prepare("INSERT INTO home_panel_layout VALUES(?,?,0,1)");
    db.transaction(() => {
      for (let i = 0; i < extraRows; i++) insert.run(String(i), i);
    })();
  }
  const store = await open(db);
  try {
    store.reconcile();
    const paragraph = await prepareContentContract("host.paragraph", {
      type: "paragraph",
      dataVersion: 1,
      kind: "block",
      isVoid: false,
    });
    const documents: { id: number; documentId: string; hash: string; state: Buffer }[] = [];
    for (let id = 1; id <= size; id++) {
      const documentId = "doc" + id;
      const doc = await createInitialNodeDocument(
        { sourceId: configuration.source, documentId, revision: "initial" },
        {
          title: "",
          bannerBg: "",
          bannerPosition: "center",
          content: Array.from({ length: 28 }, (_, index) => ({
            type: "paragraph",
            collabId: "p" + index,
            tauContract: paragraph.id,
            children: [{ text: "营养学和生活".repeat(40) + id + index }],
          })),
        },
        { [paragraph.id]: paragraph.contract }
      );
      try {
        const { state, hash } = ContentDocumentStateTable.capture(doc);
        documents.push({ id, documentId, hash, state: Buffer.from(storeDocumentState(state)) });
      } finally {
        doc.destroy();
      }
    }
    store.write(database => {
      database
        .prepare(
          "INSERT INTO project(id,create_time,update_time,title,desc,children) VALUES(1,1,1,'知识库','[]',?)"
        )
        .run(JSON.stringify(documents.map(doc => doc.id)));
      for (const { id, documentId, hash, state } of documents) {
        database
          .prepare(
            "INSERT INTO contents(id,create_time,update_time,content,count,ref_count) VALUES(?,1,1,'[]',0,1)"
          )
          .run(id);
        database
          .prepare(
            "INSERT INTO content_documents(content_id,document_id,format_version,contract_ids,revision) VALUES(?,?,4,'[]','')"
          )
          .run(id, documentId);
        database
          .prepare(
            "INSERT INTO project_item(id,title,create_time,update_time,children,parents,projects,ref_type,ref_id,content_id) VALUES(?,'',1,1,'[]','[]','[1]','',0,?)"
          )
          .run(id, id);
        database.prepare("INSERT INTO content_document_states VALUES(?,'','',?)").run(id, state);
        database.prepare("INSERT INTO content_document_history_receipts VALUES(?,?)").run(id, hash);
      }
    });
    if (extraRows) {
      const update = db.prepare("UPDATE home_panel_layout SET sort=sort+1 WHERE panel_id=?");
      for (let i = 0; i < 441; i++) store.write(() => update.run(String(i)));
    }
    return db.serialize();
  } finally {
    store.close();
  }
}

// 对大事件逐帧比较原字节，避免断言库枚举每个二进制下标。
function expectSameFrames(store: ReplicaStore, original: readonly Uint8Array[]) {
  const current = store.frames();
  expect(current.length).toBe(original.length);
  original.forEach((bytes, index) => expect(Buffer.compare(bytes, current[index])).toBe(0));
}

// 历史上一个无关的标题意图能挡住整库浏览记录。混合事务仍须等待正文准备完成。
it("浏览记录越过无关正文的等待，混合修改不可提前发出，逆序重复收件与完整重放一致", async () => {
  const db = new Database(await projectImage(4));
  const source = await open(db, { initialization: "resume" });
  const other = new Database(":memory:");
  initializeReplicaMainSchema(other, "bench");
  const target = await open(other, {}, source.checkpoint());
  try {
    source.reconcile();
    target.reconcile();
    const send = async () => {
      for (const frame of source.frames().reverse()) {
        expect(await target.receive(frame)).toBe("known");
        expect(await target.receive(frame)).toBe("known");
      }
      target.reconcile();
    };
    await send();
    const hold = (store: ReplicaStore) =>
      store.write(db =>
        db.exec(
          "INSERT INTO content_document_intents(intent_id,content_id,base_hash,kind,payload) SELECT 'edit',content_id,'','title','{}' FROM content_documents WHERE document_id='doc4'"
        )
      );
    const lastOpened = () =>
      other
        .prepare(
          "SELECT d.document_id FROM project p JOIN project_item i ON i.id=p.last_open_item_id JOIN content_documents d ON d.content_id=i.content_id"
        )
        .pluck()
        .get();
    hold(source);
    hold(target);
    source.write(db => ProjectTable.recordOpen(db, 1, 2));
    source.write(db => RandomWalkTable.markSeen(db, { kind: "project-item", id: 2 }));
    await send();
    expect(lastOpened()).toBe("doc2");
    expect(
      other
        .prepare(
          "SELECT w.seen_count FROM walk_visits w JOIN project_item i ON i.id=w.entity_id JOIN content_documents d ON d.content_id=i.content_id WHERE d.document_id='doc2'"
        )
        .pluck()
        .get()
    ).toBe(1n);
    source.write(db => db.exec("UPDATE project_item SET update_time=3 WHERE id=2"));
    await send();
    expect(
      other
        .prepare(
          "SELECT i.update_time FROM project_item i JOIN content_documents d ON i.content_id=d.content_id WHERE d.document_id='doc2'"
        )
        .pluck()
        .get()
    ).toBe(3n);
    const sent = source.frames();
    source.write(db => {
      ProjectTable.recordOpen(db, 1, 3);
      db.exec("UPDATE project_item SET update_time=2 WHERE id=4");
    });
    expectSameFrames(source, sent);
    source.write(db => ProjectTable.recordOpen(db, 1, 1));
    expectSameFrames(source, sent);
    for (const store of [source, target])
      store.write(db => db.exec("DELETE FROM content_document_intents WHERE intent_id='edit'"));
    await send();
    expect(lastOpened()).toBe("doc1");
    expect(canonicalJson(target.logicalRows())).toEqual(canonicalJson(source.logicalRows()));
    target.assertOriginalReplay();
  } finally {
    source.close();
    target.close();
  }
});

function summarize(values: number[]) {
  const sorted = values.slice().sort((a, b) => a - b);
  if (!sorted.length) throw new Error("缺少测量样本");
  const percentile = (p: number) => Number(sorted[Math.ceil(sorted.length * p) - 1].toFixed(2));
  return { count: sorted.length, p50: percentile(0.5), p95: percentile(0.95), max: percentile(1) };
}

// 预算只在独立运行的发布评测中生效。先限制无关行访问，避免硬件变快掩盖全库扫描。
it.runIf(process.env.TAU_PROJECT_PUBLICATION_BENCH === "1")(
  "大知识库浏览成本有界，外部提交后全量核验不占用主线程",
  async ({ onTestFinished }) => {
    const { directory, desktopBackgroundPlan } = await upgradeWorkers(onTestFinished);
    const results = [];
    for (const [size, extraRows] of [
      [16, 0],
      [160, 0],
      [160, 72053],
    ] as const) {
      const file = join(directory, size + "-" + extraRows + ".db");
      const seedStart = performance.now();
      writeFileSync(file, await projectImage(size, extraRows));
      const seedMs = Math.round(performance.now() - seedStart);
      const db = new Database(file);
      const { policies } = auditMainReplicationCatalog(readReplicationCatalog(db));
      const events: ReplicaDiagnosticEvent[] = [];
      const store = await open(db, {
        initialization: "resume",
        diagnostics: new ReplicaDiagnostics(configuration, event => events.push(event)),
        backgroundPlan: desktopBackgroundPlan(
          policies,
          () => undefined,
          new AbortController().signal
        ),
        onReconcileNeeded: () => undefined,
      });
      try {
        const start = performance.now();
        const stages = new Set<string>();
        await store.prepareOpening(yieldTask, progress => {
          if ((progress.completed ?? 0) > 0) stages.add(progress.stage);
        });
        expect(stages.has("scanning") && stages.has("applying")).toBe(true);
        const openMs = Math.round(performance.now() - start);
        const facts = Number(db.prepare("SELECT count(*) FROM replica_rows").pluck().get());
        const eventCount = Number(db.prepare("SELECT count(*) FROM replica_events").pluck().get());
        if (extraRows) {
          expect(facts).toBeGreaterThanOrEqual(72695);
          expect(eventCount).toBeGreaterThanOrEqual(442);
        }
        const proxy = managedReplicaDatabase(store);
        const project: number[] = [],
          walk: number[] = [],
          publication: number[] = [],
          wait: number[] = [],
          stall: number[] = [];
        let maxRows = 0,
          maxChecks = 0;
        const measurements = events.length;
        for (let i = 0; i < 12; i++) {
          const before = performance.now();
          if (i % 2) RandomWalkTable.markSeen(proxy, { kind: "project-item", id: i + 1 });
          else ProjectTable.recordOpen(proxy, 1, i + 1);
          (i % 2 ? walk : project).push(performance.now() - before);
        }
        for (const event of events.slice(measurements)) {
          if (event.action !== "transaction" || event.role !== "source") continue;
          if (
            event.observedRows === undefined ||
            event.checkedScopes === undefined ||
            event.publicationMs === undefined
          )
            throw new Error("缺少发布范围或耗时诊断");
          maxRows = Math.max(maxRows, event.observedRows);
          maxChecks = Math.max(maxChecks, event.checkedScopes);
          publication.push(event.publicationMs);
        }
        expect(publication.length).toBe(project.length + walk.length);
        const original = store.frames();
        for (let i = 0; i < (extraRows ? 1 : 3); i++) {
          const other = new Database(file);
          try {
            other
              .prepare(
                "INSERT OR REPLACE INTO schema_meta(key,value,updated_at) VALUES('bench-key',?,0)"
              )
              .run(String(i));
          } finally {
            other.close();
          }
          const started = performance.now();
          let previous = started,
            longest = 0;
          const tick = () => {
            const now = performance.now();
            longest = Math.max(longest, now - previous);
            previous = now;
          };
          const timer = setInterval(tick, 5);
          try {
            const probe = () => db.prepare("SELECT 1").get();
            await Promise.all([
              prepareDatabaseCommand(proxy, probe),
              prepareDatabaseCommand(proxy, probe),
            ]);
            executeDatabaseCommand(proxy, probe);
          } finally {
            tick();
            clearInterval(timer);
          }
          wait.push(performance.now() - started);
          stall.push(longest);
        }
        expectSameFrames(store, original);
        expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
        expect(db.pragma("foreign_key_check")).toEqual([]);
        expect(db.prepare("SELECT event_id FROM replica_publication_pending").all()).toEqual([]);
        expect(
          db.prepare("SELECT event_id FROM replica_applications WHERE status!='applied'").all()
        ).toEqual([]);
        const recoveries = events
          .slice(measurements)
          .filter(
            event =>
              event.step === "write-verification" &&
              event.reason === "external-commit" &&
              event.outcome === "applied"
          ).length;
        const foreground = events
          .slice(measurements)
          .filter(
            event => event.role === "source" && event.step === "replay" && event.mode === "full"
          ).length;
        results.push({
          size,
          facts,
          eventCount,
          seedMs,
          openMs,
          project: summarize(project),
          walk: summarize(walk),
          publication: summarize(publication),
          maxRows,
          maxChecks,
          wait: summarize(wait),
          stall: summarize(stall),
          recoveries,
          foreground,
        });
      } finally {
        store.close();
      }
    }
    const report = {
      createdAt: new Date().toISOString(),
      node: process.version,
      platform: platform(),
      arch: arch(),
      cores: cpus().length,
      results,
    };
    const output = resolve("output/replica-performance");
    mkdirSync(output, { recursive: true });
    writeFileSync(join(output, "latest.json"), JSON.stringify(report, null, 2));
    console.log("同步发布基准（毫秒）", JSON.stringify(report));
    for (const sample of results) {
      expect(sample.openMs).toBeLessThan(15000);
      expect(sample.wait.max).toBeLessThan(15000);
      expect(sample.maxChecks).toBe(0);
      expect(sample.maxRows).toBeLessThanOrEqual(2);
      expect(sample.foreground).toBe(0);
      expect(sample.recoveries).toBe(sample.wait.count);
      expect(sample.project.p95).toBeLessThan(100);
      expect(sample.walk.p95).toBeLessThan(100);
      expect(sample.stall.max).toBeLessThan(500);
    }
  },
  240000
);

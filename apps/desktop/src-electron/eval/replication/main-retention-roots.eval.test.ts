import { measureReplicaWork } from "@tau/database-replication/diagnostics";
import { chromium } from "@playwright/test";
import { createInitialNodeDocument, documentHistorySchema } from "@tau/collaboration";
import { standardReplicaCodecs } from "@tau/collaboration/replication";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { mainReplicaRootContributor } from "@tau/database-replication/main/retention-roots";
import { ReplicaStore } from "@tau/database-replication/store";
import { bytesHash } from "@tau/database-replication/transport";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { prepareContentContract } from "@tau/db-schema/content-contracts";
import { auditMainReplicationCatalog } from "@tau/db-schema/main-replication";
import {
  canonicalJson,
  resourceValueReference,
  type TablePolicy,
} from "@tau/db-schema/replication";
import cacheSchema from "@tau/db-schema/schema/collaboration.sql?raw";
import schema from "@tau/db-schema/schema/main.sql?raw";
import { rootPayload, STORAGE_PROTOCOL } from "@tau/db-schema/sync-protocol";
import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createServer } from "vite";
import { expect, it } from "vitest";
import * as Y from "yjs";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";

const definitions = (() => {
  const db = new Database(":memory:");
  db.exec(schema);
  try {
    return [
      "resource_blobs",
      "resource_local_files",
      "contents",
      "content_documents",
      "content_document_states",
      "content_document_intents",
      "document_history_entries",
      "content_history_versions",
      "local_recovery_records",
      "local_recovery_record_parts",
    ]
      .map(name => {
        const sql = db
          .prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name=?")
          .pluck()
          .get(name);
        if (typeof sql !== "string") throw new Error("存储夹具缺少正式定义");
        return sql;
      })
      .join(";\n");
  } finally {
    db.close();
  }
})();

function material(byte: number) {
  const value = {
    format: STORAGE_PROTOCOL.format,
    version: STORAGE_PROTOCOL.version,
    name: "resource",
    size: 1,
    chunks: [{ size: 1, sha256: bytesHash(Uint8Array.of(byte)) }],
    rootHash: "",
  };
  value.rootHash = bytesHash(rootPayload(value));
  return value;
}
async function fixture(platform: "node" | "wasm") {
  const runtime = platform === "wasm" ? await WasmReplicaRuntime.create() : undefined;
  const driver = runtime ? runtime.open() : new ReplicaDriver();
  driver.db.exec(definitions);
  const blobs = {
    cached: material(1),
    body: material(2),
    pinned: material(3),
    hot: material(4),
    private: material(5),
  };
  for (const name of ["cached", "body", "pinned", "hot"] as const)
    driver.db
      .prepare("INSERT INTO resource_blobs VALUES(?,?)")
      .run(blobs[name].rootHash, canonicalJson(blobs[name]));
  driver.db
    .prepare("INSERT INTO resource_local_files VALUES(?,?)")
    .run(blobs.cached.rootHash, "private-materialized-cache");
  driver.db.exec(
    "INSERT INTO contents(id,create_time,update_time)VALUES(1,1,1);INSERT INTO content_documents(content_id,document_id,format_version,contract_ids,revision)VALUES(1,'private-document',4,'[]','private-revision')"
  );
  const paragraph = await prepareContentContract("roots.paragraph", {
    type: "paragraph",
    dataVersion: 1,
    kind: "block",
    isVoid: false,
  });
  const doc = await createInitialNodeDocument(
    { sourceId: "private-materials", documentId: "private-document", revision: "private-revision" },
    {
      title: "",
      bannerBg: `tau-resource:${blobs.body.rootHash}`,
      bannerPosition: "center",
      content: [
        {
          type: "paragraph",
          collabId: "p",
          tauContract: paragraph.id,
          children: [{ text: "私有正文" }],
        },
      ],
    },
    { [paragraph.id]: paragraph.contract },
    { allowLocalResources: true }
  );
  const state = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  driver.db
    .prepare("INSERT INTO content_document_states VALUES(1,'private-revision',?,?)")
    .run(bytesHash(state), state);
  const declared = auditMainReplicationCatalog(readReplicationCatalog(driver.db)).policies;
  const policies: Record<string, TablePolicy> = Object.fromEntries(
    Object.entries(declared).map(([table, policy]) => [table, { ...policy, scope: "local" }])
  );
  policies.resource_blobs = declared.resource_blobs!;
  let hotComplete = false,
    resourcesComplete = true;
  const contributor = mainReplicaRootContributor(["content"], {
    resources: () => ({ complete: resourcesComplete, ids: [blobs.pinned.rootHash] }),
    content: {
      read: () => ({
        complete: hotComplete,
        roots: [resourceValueReference(`tau-resource:${blobs.hot.rootHash}`).target],
      }),
    },
  });
  const configuration = { source: "private-materials", epoch: "epoch", actor: platform };
  const store = await ReplicaStore.open(
    driver,
    configuration,
    policies,
    undefined,
    undefined,
    standardReplicaCodecs,
    { protocolEpoch: 1, compatibleReadEpochs: [], localRoots: contributor }
  );
  return {
    declarations: declared,
    policies,
    driver,
    store,
    blobs,
    setHot: (value: boolean) => {
      hotComplete = value;
    },
    setResources: (value: boolean) => {
      resourcesComplete = value;
    },
    read: () => store.retentionRoots("resource_blobs"),
  };
}
const ids = (roots: ReturnType<ReplicaStore["retentionRoots"]>) =>
  roots.roots.map(ref => JSON.parse(ref.key)[0][1].values[0].value).sort();

for (const platform of ["node", "wasm"] as const) {
  it.runIf(process.env.TAU_REPLAY_PRESSURE === "1")(
    `${platform}千篇正文第二轮盘点不重放未改状态，最后一篇损坏仍阻止删除`,
    async () => {
      const f = await fixture(platform);
      const db = f.driver.db;
      try {
        f.setHot(true);
        const original = db
          .prepare("SELECT state FROM content_document_states")
          .pluck()
          .get() as Uint8Array;
        const content = db.prepare(
          "INSERT INTO contents(id,create_time,update_time) VALUES(?,1,1)"
        );
        const metadata = db.prepare(
          "INSERT INTO content_documents(content_id,document_id,format_version,contract_ids,revision) VALUES(?,?,4,'[]','private-revision')"
        );
        const insert = db.prepare(
          "INSERT INTO content_document_states VALUES(?,'private-revision',?,?)"
        );
        db.transaction(() => {
          for (let id = 2; id <= 1000; id++) {
            const doc = new Y.Doc({ gc: false });
            Y.applyUpdate(doc, new Uint8Array(original));
            const name = "private-document-" + id;
            doc.getMap("meta").set("documentId", name);
            const state = Y.encodeStateAsUpdate(doc);
            doc.destroy();
            content.run(id);
            metadata.run(id, name);
            insert.run(id, bytesHash(state), state);
          }
        })();
        const cold = measureReplicaWork(db);
        const roots = f.read();
        expect(roots.complete).toBe(true);
        expect(ids(roots)).toContain(f.blobs.body.rootHash);
        expect(cold().resourceStateReplays).toBeGreaterThan(0);
        const hot = measureReplicaWork(db);
        expect(f.read()).toEqual(roots);
        expect(hot().resourceStateReplays).toBe(0);
        db.exec("UPDATE content_document_states SET state=X'01' WHERE content_id=1000");
        expect(f.read().complete).toBe(false);
      } finally {
        f.store.close();
      }
    },
    30000
  );

  it(`${platform}本机缓存、私有正文与热缓存及打开的资源共同持有，未采用的本机原件无需伪造同步行`, async () => {
    const f = await fixture(platform);
    try {
      expect(f.read()).toMatchObject({
        complete: false,
        blockers: expect.arrayContaining(["local-roots-unconfirmed"]),
      });
      f.setHot(true);
      expect(f.read().complete).toBe(true);
      expect(ids(f.read())).toEqual(
        Object.entries(f.blobs)
          .filter(([name]) => name !== "private")
          .map(([, value]) => value.rootHash)
          .sort()
      );
      // 旧私有材料没有复制身份，检查不能为了持有而补造一条同步事实。
      f.driver.db
        .prepare("INSERT INTO resource_blobs VALUES(?,?)")
        .run(f.blobs.private.rootHash, canonicalJson(f.blobs.private));
      const privateRef = resourceValueReference(`tau-resource:${f.blobs.private.rootHash}`).target;
      expect(f.store.logicalRow(privateRef)).toBeUndefined();
      const before = f.driver.db.serialize(),
        result = f.read();
      expect(result.complete).toBe(true);
      expect(ids(result)).toEqual(
        Object.values(f.blobs)
          .map(value => value.rootHash)
          .sort()
      );
      expect(Buffer.compare(f.driver.db.serialize(), before)).toBe(0);
      const directory = resolve("../../output/replica-business/main-retention-roots", randomUUID());
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, `${platform}.sqlite`), before);
      writeFileSync(join(directory, "roots.json"), canonicalJson(result));
      writeFileSync(
        join(directory, "witness.json"),
        canonicalJson({
          pinned: f.blobs.pinned.rootHash,
          hot: f.blobs.hot.rootHash,
          private: f.blobs.private.rootHash,
        })
      );
      console.info("[main-retention-roots]", directory);
      f.setResources(false);
      expect(f.read().complete).toBe(false);
    } finally {
      f.store.close();
    }
  });
  it(`${platform}私有旧恢复包或损坏的正文原件不能被完整见证掩盖，检查保留原值`, async () => {
    const f = await fixture(platform);
    try {
      f.setHot(true);
      f.driver.db.exec(
        "INSERT INTO local_recovery_records VALUES('original','source','private','retained','private-table',1,1);INSERT INTO local_recovery_record_parts VALUES('original',0,x'FF')"
      );
      const before = f.driver.db.serialize();
      expect(f.read()).toMatchObject({
        complete: false,
        blockers: expect.arrayContaining(["opaque-material"]),
      });
      expect(Buffer.compare(f.driver.db.serialize(), before)).toBe(0);
      f.driver.db.exec("UPDATE content_document_states SET state_hash='mismatch'");
      const mismatched = f.driver.db.serialize();
      expect(f.read()).toMatchObject({
        complete: false,
        blockers: expect.arrayContaining(["inspection-failed"]),
      });
      expect(Buffer.compare(f.driver.db.serialize(), mismatched)).toBe(0);
      f.driver.db.exec("UPDATE content_document_states SET state=x'FF'");
      const damaged = f.driver.db.serialize();
      expect(f.read()).toMatchObject({
        complete: false,
        blockers: expect.arrayContaining(["inspection-failed"]),
      });
      expect(Buffer.compare(f.driver.db.serialize(), damaged)).toBe(0);
    } finally {
      f.store.close();
    }
  });
}

it.runIf(process.env.TAU_REPLICA_RETENTION_ROOTS === "1")(
  "实际Worker文件规划读取移动缓存根，热输入与原生写入撤销见证且损坏分片保全原件",
  async () => {
    const f = await fixture("wasm"),
      cache = new Database(":memory:");
    cache.exec(cacheSchema);
    cache.exec(documentHistorySchema);
    cache.exec(
      "CREATE TABLE local_content_history(document_id TEXT,sequence INTEGER,baseline_id TEXT,checkpoint INTEGER,state BLOB,operation_id TEXT,metadata TEXT)"
    );
    const doc = new Y.Doc({ gc: false });
    Y.applyUpdate(
      doc,
      f.driver.db.prepare("SELECT state FROM content_document_states").pluck().get() as Uint8Array
    );
    doc.getMap("meta").set("bannerBg", `tau-resource:${f.blobs.hot.rootHash}`);
    const state = Y.encodeStateAsUpdate(doc);
    doc.destroy();
    cache
      .prepare("INSERT INTO sessions VALUES(?,?,?,?)")
      .run(
        "private-document",
        JSON.stringify({ id: "private-document", mode: "local" }),
        state,
        bytesHash(state)
      );
    const image = cache.serialize(),
      original = f.driver.db.serialize();
    const server = await createServer({
      configFile: false,
      root: resolve("../mobile"),
      logLevel: "error",
      server: { host: "127.0.0.1", port: 0, watch: null, hmr: false },
    });
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    try {
      await server.listen();
      const address = server.httpServer?.address();
      if (!address || typeof address === "string") throw new Error("validation server absent");
      browser = await chromium.launch({
        headless: true,
        channel: process.env.TAU_BROWSER_CHANNEL ?? "chrome",
      });
      const page = await browser.newPage();
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.goto(`http://127.0.0.1:${address.port}/validation/replication/retention.html`);
      const result = await page.evaluate(
        input =>
          new Promise<Record<string, unknown>>((resolve, reject) => {
            const worker = new Worker("/validation/replication/retention.worker.ts", {
              type: "module",
            });
            worker.onmessage = ({ data }) => {
              worker.terminate();
              if (data.ok) resolve(data.value);
              else reject(new Error(data.error));
            };
            worker.onerror = event => {
              worker.terminate();
              reject(new Error(event.message));
            };
            worker.postMessage(input);
          }),
        {
          main: Array.from(original),
          cache: Array.from(image),
          policies: f.policies,
          declarations: f.declarations,
          profile: f.store.profile.hash,
        }
      );
      expect(result).toMatchObject({
        complete: true,
        validBefore: true,
        liveChanged: false,
        nativeChanged: false,
        released: 2,
        corruptRejected: true,
        mainUnchanged: true,
        filesAfterClose: 0,
      });
      expect(result.rootIds).toContain(f.blobs.hot.rootHash);
      expect(errors).toEqual([]);
      expect(Buffer.compare(cache.serialize(), image)).toBe(0);
      expect(Buffer.compare(f.driver.db.serialize(), original)).toBe(0);
      const output = resolve("../../output/replica-business/mobile-cache-roots", randomUUID());
      mkdirSync(output, { recursive: true });
      writeFileSync(join(output, "main.sqlite"), original);
      writeFileSync(join(output, "cache.sqlite"), image);
      writeFileSync(join(output, "roots.json"), JSON.stringify(result));
      console.info("[mobile-cache-roots]", output);
    } finally {
      await browser?.close();
      await server.close();
      cache.close();
      f.store.close();
    }
  },
  60000
);

// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { ContentSaveSnapshot } from "../content-document-state";
import { LocalContentCheckpoint } from "../local-content-checkpoint";
import { localContentNative } from "./content-state-native";
import type { ContentDetailResponse } from "../../types";
import * as Y from "yjs";
import {
  createNodeDocument,
  NodeTree,
  bytesToBase64,
  readDocumentIdentity,
} from "@tau/collaboration";
import { prepareContentContract } from "@tau/db-schema/content-contracts";
import { recoverNativeCache } from "../cache-recovery";
import type { CachedContentSession } from "../tauri";
import { nativeCachePort } from "./cache-recovery.native-ports";

const io = vi.hoisted(() => ({
  port: undefined as ReturnType<typeof nativeCachePort> | undefined,
  loseAck: false,
  beforeAdopt: undefined as (() => Promise<void>) | undefined,
}));
vi.mock("../tauri", () => ({
  collabCacheRecoveryRead: async (payload: Record<string, unknown>) => {
    if (!io.port) throw new Error("no native cache");
    return io.port.request({ action: "read", payload });
  },
  collabReadCache: async (id: string) => {
    if (!io.port) throw new Error("no native cache");
    return io.port.request({ action: "cache", id });
  },
  collabAdoptCache: async (write: unknown, adoption: unknown) => {
    if (!io.port) throw new Error("no native cache");
    const before = io.beforeAdopt;
    io.beforeAdopt = undefined;
    await before?.();
    const value = await io.port.request({ action: "adopt", payload: { write, adoption } });
    if (io.loseAck) {
      io.loseAck = false;
      throw new Error("lost acknowledgement");
    }
    return value;
  },
}));
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  io.loseAck = false;
  io.beforeAdopt = undefined;
  for (const run of cleanup.splice(0).reverse()) await run();
  io.port = undefined;
});
const sqlText = (value: unknown) => "'" + String(value).replaceAll("'", "''") + "'";
const code = (doc: Y.Doc) => {
  const tree = new NodeTree(doc);
  try {
    return tree.textField("source", "code").toString();
  } finally {
    tree.dispose();
  }
};
async function fixture(
  value = "未确认源码",
  shared = false,
  withDraft = true,
  createCurrent = true
) {
  const directory = mkdtempSync(join(tmpdir(), "tau-native-cache-recovery-"));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const port = nativeCachePort(directory);
  io.port = port;
  cleanup.push(() => port.close());
  const mainSql = readFileSync(resolve("../../packages/db-schema/schema/main.sql"), "utf8");
  await port.request({
    action: "mainSQL",
    sql:
      mainSql +
      "\nINSERT INTO schema_meta VALUES('local_generation','generation',1); INSERT INTO library_identity VALUES(1,'library','baseline',NULL,1); INSERT INTO contents(id,create_time,update_time,content) VALUES(7,1,1,'[]'); INSERT INTO content_documents(content_id,document_id,format_version,contract_ids,revision) VALUES(7,'document',2,'[]','revision');",
  });
  const contract = await prepareContentContract("native-source", {
    type: "source",
    kind: "block",
    isVoid: true,
    dataVersion: 1,
    collaboration: { textFields: ["code"] },
  });
  const doc = await createNodeDocument(
    { documentId: "document", baselineId: "baseline", epoch: 0 },
    {
      title: "标题",
      bannerBg: "",
      bannerPosition: "center",
      content: [
        {
          type: "source",
          collabId: "source",
          tauContract: contract.id,
          code: "原文",
          children: [{ text: "" }],
        },
      ],
    },
    { [contract.id]: contract.contract }
  );
  cleanup.push(() => doc.destroy());
  const metadata: CachedContentSession = {
    id: shared ? "document" : "local:library:document:generation",
    mode: shared ? "shared" : "local",
    ownerId: "local",
    role: "owner",
    status: "active",
    members: [],
    updatedAt: 1,
    serverUrl: shared ? "https://collaboration.example" : "",
    title: "标题",
    connection: "connected",
    pending: false,
    leaving: false,
    baselineId: "baseline",
    epoch: 0,
    source: {
      databaseName: "library",
      generation: "generation",
      contentId: 7,
      contentCreatedAt: 1,
      librarySourceId: "library",
      contentDocumentId: "document",
      projectionRevision: "revision",
    },
  };
  const base = Y.encodeStateAsUpdate(doc),
    peer = new Y.Doc({ gc: false });
  Y.applyUpdate(peer, base);
  cleanup.push(() => peer.destroy());
  const write = (state: Uint8Array) => ({
    documentId: metadata.id,
    metadata,
    resources: [],
    references: [],
    state: bytesToBase64(state),
  });
  await port.request({ action: "snapshot", payload: write(base) });
  const vector = Y.encodeStateVector(peer),
    tree = new NodeTree(peer);
  try {
    tree.textField("source", "code").insert(2, "离线");
  } finally {
    tree.dispose();
  }
  await port.request({ action: "append", payload: write(Y.encodeStateAsUpdate(peer, vector)) });
  if (withDraft)
    await port.request({
      action: "input",
      payload: {
        documentId: metadata.id,
        baselineId: "baseline",
        epoch: 0,
        viewId: "view",
        nodeId: "source",
        field: "code",
        value,
        revision: "revision",
        sequence: 1,
        baseValue: "原文离线",
      },
    });
  await port.request({
    action: "sql",
    sql: `INSERT INTO settings VALUES('device-private',${sqlText(JSON.stringify({ secret: "fixture secret" }))});`,
  });
  await port.request({ action: "discard", id: metadata.id });
  if (shared) {
    metadata.role = "editor";
    metadata.ownerId = "current-owner";
  }
  if (createCurrent) await port.request({ action: "snapshot", payload: write(base) });
  const read = <T>(sql: string) => {
    const db = new DatabaseSync(join(directory, "collaboration.db"), { readOnly: true });
    try {
      return db.prepare(sql).all() as T[];
    } finally {
      db.close();
    }
  };
  const recover = () =>
    recoverNativeCache({
      doc,
      metadata,
      paths: new Map(),
      origin: "native-recovery",
      check: () => undefined,
    });
  return { port, doc, metadata, base, peer, write, read, recover, directory };
}
const run = it.runIf(Boolean(process.env.TAU_NATIVE_CACHE_RECOVERY_BIN));
run(
  "同份未确认源码经两个真实原生缓存独立恢复后合并不重复",
  async () => {
    const f = await fixture();
    const directory = mkdtempSync(join(tmpdir(), "tau-native-cache-fork-"));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    await f.port.request({ action: "backup", path: join(directory, "collaboration.db") });
    await f.port.request({
      action: "mainSQL",
      sql: `VACUUM INTO ${sqlText(join(directory, "main.db"))}`,
    });
    const port = nativeCachePort(directory);
    cleanup.push(() => port.close());
    await port.request({ action: "sql", sql: "PRAGMA journal_mode=DELETE" });
    const doc = new Y.Doc({ gc: false });
    cleanup.push(() => doc.destroy());
    Y.applyUpdate(doc, f.base);
    const output =
      process.env.TAU_CACHE_PARALLEL_OUTPUT &&
      join(process.env.TAU_CACHE_PARALLEL_OUTPUT, "mobile");
    if (output) {
      mkdirSync(output, { recursive: true });
      await f.port.request({ action: "backup", path: join(output, "source.db") });
      writeFileSync(
        join(output, "expected.json"),
        JSON.stringify({
          cacheId: f.metadata.id,
          node: "source",
          field: "code",
          value: "未确认源码",
        })
      );
    }
    for (const [target, writer, prefix] of [
      [f.doc, f.port, "甲"],
      [doc, port, "乙"],
    ] as const) {
      const before = Y.encodeStateVector(target);
      target.getText("title").insert(0, prefix);
      await writer.request({
        action: "append",
        payload: f.write(Y.encodeStateAsUpdate(target, before)),
      });
    }
    await f.recover();
    io.port = port;
    await recoverNativeCache({
      doc,
      metadata: structuredClone(f.metadata),
      paths: new Map(),
      origin: "native-recovery",
      check: () => undefined,
    });
    expect(code(f.doc)).toBe("未确认源码");
    expect(code(doc)).toBe("未确认源码");
    if (output) {
      await f.port.request({ action: "backup", path: join(output, "left.db") });
      await port.request({ action: "backup", path: join(output, "right.db") });
    }
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(f.doc));
    Y.applyUpdate(f.doc, Y.encodeStateAsUpdate(doc));
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(f.doc));
    expect(code(doc)).toBe("未确认源码");
    expect(code(f.doc)).toBe("未确认源码");
    expect(doc.getText("title").toString()).toContain("甲");
    expect(doc.getText("title").toString()).toContain("乙");
    expect(Y.encodeStateAsUpdate(doc)).toEqual(Y.encodeStateAsUpdate(f.doc));
  },
  30_000
);
run(
  "真实原生端口恢复原文档及源码，重复接纳不改变原包或再生成恢复历史",
  async () => {
    const f = await fixture(),
      original = f.doc;
    const packets = f.read(
      "SELECT record_id,part_index,data FROM recovery_record_parts ORDER BY record_id,part_index"
    );
    await f.recover();
    expect(f.doc).toBe(original);
    expect(code(f.doc)).toBe("未确认源码");
    expect(
      f.read(
        "SELECT record_id,part_index,data FROM recovery_record_parts ORDER BY record_id,part_index"
      )
    ).toEqual(packets);
    const rows = f.read("SELECT id,state_hash FROM cache_recovery_adoptions ORDER BY id");
    await f.recover();
    expect(f.read("SELECT id,state_hash FROM cache_recovery_adoptions ORDER BY id")).toEqual(rows);
    expect(
      f.read(
        "SELECT metadata FROM local_content_history WHERE json_extract(metadata,'$.source')='cache-recovery'"
      )
    ).toHaveLength(1);
    expect(f.read("SELECT value FROM settings WHERE key='device-private'")).toEqual([
      { value: '{"secret":"fixture secret"}' },
    ]);
  },
  30_000
);
run(
  "原生COMMIT失败保留原图与队列，移除故障后同一文档继续恢复",
  async () => {
    const f = await fixture(),
      before = Y.encodeStateAsUpdate(f.doc);
    await f.port.request({
      action: "sql",
      sql: "PRAGMA foreign_keys=ON;CREATE TABLE cache_recovery_fault_parent(id TEXT PRIMARY KEY);CREATE TABLE cache_recovery_fault_child(id TEXT REFERENCES cache_recovery_fault_parent(id) DEFERRABLE INITIALLY DEFERRED);CREATE TEMP TRIGGER fail_adoption AFTER INSERT ON cache_recovery_adoption_materials BEGIN INSERT INTO cache_recovery_fault_child VALUES('missing');END;",
    });
    await expect(f.recover()).rejects.toThrow("FOREIGN KEY");
    expect(Y.encodeStateAsUpdate(f.doc)).toEqual(before);
    expect(f.read("SELECT id FROM cache_recovery_adoptions")).toEqual([]);
    await f.port.request({ action: "sql", sql: "DROP TRIGGER fail_adoption" });
    await f.recover();
    expect(code(f.doc)).toBe("未确认源码");
  },
  30_000
);
run(
  "原生提交后丢确认仍复用耐久源码身份，不改变当前Y.Doc或重复写历史",
  async () => {
    const f = await fixture(),
      before = Y.encodeStateAsUpdate(f.doc);
    io.loseAck = true;
    await expect(f.recover()).rejects.toThrow("lost acknowledgement");
    expect(Y.encodeStateAsUpdate(f.doc)).toEqual(before);
    const receipts = f.read<{ state: Uint8Array }>("SELECT state FROM cache_recovery_adoptions");
    expect(receipts).toHaveLength(1);
    await f.recover();
    expect(Buffer.from(Y.encodeStateAsUpdate(f.doc))).toEqual(Buffer.from(receipts[0].state));
    expect(code(f.doc)).toBe("未确认源码");
    expect(
      f.read(
        "SELECT metadata FROM local_content_history WHERE json_extract(metadata,'$.source')='cache-recovery'"
      )
    ).toHaveLength(1);
  },
  30_000
);
run(
  "原生缓存并发前进使旧前缀拒绝，恢复保留新输入并留下冲突原稿",
  async () => {
    const f = await fixture();
    io.beforeAdopt = async () => {
      const peer = new Y.Doc({ gc: false });
      Y.applyUpdate(peer, f.base);
      const vector = Y.encodeStateVector(peer),
        tree = new NodeTree(peer);
      try {
        tree.textField("source", "code").insert(0, "本机新输入：");
      } finally {
        tree.dispose();
      }
      await f.port.request({
        action: "append",
        payload: f.write(Y.encodeStateAsUpdate(peer, vector)),
      });
      peer.destroy();
    };
    await f.recover();
    expect(code(f.doc)).toBe("本机新输入：原文离线");
    expect(
      f.read(
        "SELECT metadata FROM local_content_history WHERE json_extract(metadata,'$.source')='cache-recovery'"
      )
    ).toEqual([]);
    expect(f.read("SELECT status FROM cache_recovery_batches")).toEqual([{ status: "pending" }]);
  },
  30_000
);
run(
  "资料库代次已替换时拒绝接纳，保全正文、恢复包与未确认输入",
  async () => {
    const f = await fixture(),
      before = Y.encodeStateAsUpdate(f.doc),
      packets = f.read(
        "SELECT record_id,part_index,data FROM recovery_record_parts ORDER BY record_id,part_index"
      );
    await f.port.request({
      action: "mainSQL",
      sql: "UPDATE schema_meta SET value='new-generation' WHERE key='local_generation'",
    });
    await expect(f.recover()).rejects.toThrow("DATABASE_REPLACED");
    expect(Y.encodeStateAsUpdate(f.doc)).toEqual(before);
    expect(f.read("SELECT id FROM cache_recovery_adoptions")).toEqual([]);
    expect(
      f.read(
        "SELECT record_id,part_index,data FROM recovery_record_parts ORDER BY record_id,part_index"
      )
    ).toEqual(packets);
    expect(readDocumentIdentity(f.doc)).toEqual(readDocumentIdentity(f.peer));
  },
  30_000
);

run(
  "普通保存先接纳恢复，未确认的主库保存回执结算前不换成后到草稿",
  async () => {
    const f = await fixture(),
      native = localContentNative(),
      context = { database: "library", generation: "generation", version: 0 };
    const initial: ContentDetailResponse = {
      contentId: 7,
      createTime: 1,
      updateTime: 1,
      count: 0,
      card: null,
      librarySourceId: "library",
      documentId: "document",
      revision: "revision",
      content: [],
      contracts: {},
    };
    await native.read(initial);
    const snapshot = ContentSaveSnapshot.capture(f.doc, initial, context),
      prepared = await snapshot.prepare();
    const head = await native.save({ ...prepared, snapshot, writeContext: context, count: 0 }),
      base = await native.read(head);
    const checkpoint = new LocalContentCheckpoint(f.doc, head, base, context, {
      assertActive: () => undefined,
      load: () => native.load(7),
      read: native.read,
      flush: async () => undefined,
      observed: async () => undefined,
      recover: async () => {
        await f.recover();
      },
    });
    cleanup.push(() => checkpoint.dispose());
    await expect(
      checkpoint.save(async payload => {
        await native.save(payload);
        throw new Error("lost main acknowledgement");
      })
    ).rejects.toThrow("lost main acknowledgement");
    expect(code(f.doc)).toBe("未确认源码");
    await f.port.request({
      action: "input",
      payload: {
        documentId: f.metadata.id,
        baselineId: "baseline",
        epoch: 0,
        viewId: "later-view",
        nodeId: "source",
        field: "code",
        value: "后到草稿",
        revision: "later",
        sequence: 1,
        baseValue: "未确认源码",
      },
    });
    await f.port.request({ action: "discard", id: f.metadata.id });
    await f.port.request({ action: "snapshot", payload: f.write(Y.encodeStateAsUpdate(f.doc)) });
    const acknowledged = await checkpoint.save(native.save);
    expect((acknowledged.content[0] as unknown as { code: string }).code).toBe("未确认源码");
    expect(code(f.doc)).toBe("未确认源码");
    const saved = await checkpoint.save(native.save);
    expect((saved.content[0] as unknown as { code: string }).code).toBe("后到草稿");
    expect(code(f.doc)).toBe("后到草稿");
  },
  30_000
);
run(
  "超过旧移动限制但仍属共同文档容量的大源码草稿可以按原字节接纳",
  async () => {
    const value = "多端恢复原件".repeat(70_000),
      f = await fixture(value);
    await f.recover();
    const hash = (value: string) => createHash("sha256").update(value).digest("hex");
    expect(hash(code(f.doc))).toBe(hash(value));
    await f.recover();
    expect(
      f.read(
        "SELECT metadata FROM local_content_history WHERE json_extract(metadata,'$.source')='cache-recovery'"
      )
    ).toHaveLength(1);
  },
  60_000
);

run(
  "共享原件按同一房间接纳，旧拥有者与写权限不会替代当前授权",
  async () => {
    const f = await fixture("成员源码", true),
      authority = { role: f.metadata.role, ownerId: f.metadata.ownerId };
    await f.recover();
    expect(code(f.doc)).toBe("成员源码");
    expect({ role: f.metadata.role, ownerId: f.metadata.ownerId }).toEqual(authority);
    const saved = await f.port.request<{ metadata: CachedContentSession }>({
      action: "cache",
      id: f.metadata.id,
    });
    expect({ role: saved.metadata.role, ownerId: saved.metadata.ownerId }).toEqual(authority);
    expect(f.read("SELECT metadata FROM local_content_history")).toEqual([]);
  },
  30_000
);

run(
  "迟到旧视图增量所需的先行事实在原件中时合并补齐，不能丢弃增量或覆盖新输入",
  async () => {
    const f = await fixture(),
      vector = Y.encodeStateVector(f.peer),
      tree = new NodeTree(f.peer);
    try {
      tree.textField("source", "code").insert(0, "旧视图继续：");
    } finally {
      tree.dispose();
    }
    await f.port.request({
      action: "append",
      payload: f.write(Y.encodeStateAsUpdate(f.peer, vector)),
    });
    await f.recover();
    expect(code(f.doc)).toBe("旧视图继续：原文离线");
    expect(f.doc.store.pendingStructs).toBeNull();
    expect(f.doc.store.pendingDs).toBeNull();
    expect(f.read("SELECT status FROM cache_recovery_batches")).toEqual([{ status: "pending" }]);
  },
  30_000
);

run(
  "缺先行结构的活动缓存保全后，下一次普通恢复仍能沿前批事实接回迟到输入",
  async () => {
    const f = await fixture("", false, false),
      vector = Y.encodeStateVector(f.peer),
      tree = new NodeTree(f.peer);
    try {
      tree.textField("source", "code").insert(0, "保全后输入：");
    } finally {
      tree.dispose();
    }
    await f.port.request({
      action: "append",
      payload: f.write(Y.encodeStateAsUpdate(f.peer, vector)),
    });
    await f.port.request({ action: "discard", id: f.metadata.id });
    await f.port.request({ action: "snapshot", payload: f.write(f.base) });
    await f.recover();
    expect(code(f.doc)).toBe("保全后输入：原文离线");
    expect(f.doc.store.pendingStructs).toBeNull();
    expect(f.doc.store.pendingDs).toBeNull();
  },
  30_000
);

run(
  "只剩原行与可信正文时先建立原基线，初始化丢确认后仍能接回输入且保留原件",
  async () => {
    const f = await fixture("原件输入", false, true, false),
      before = Y.encodeStateAsUpdate(f.doc);
    const records = f.read("SELECT id FROM recovery_records ORDER BY id");
    io.loseAck = true;
    await expect(f.recover()).rejects.toThrow("lost acknowledgement");
    expect(Y.encodeStateAsUpdate(f.doc)).toEqual(before);
    expect(f.read("SELECT id FROM cache_recovery_adoptions")).toEqual([]);
    await f.recover();
    expect(code(f.doc)).toBe("原件输入");
    expect(f.read("SELECT id FROM recovery_records ORDER BY id")).toEqual(records);
  },
  30_000
);

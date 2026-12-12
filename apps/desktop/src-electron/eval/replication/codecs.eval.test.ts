// @vitest-environment node
import { chatSessionOwnerTables } from "@tau/db-schema/schema/main/20_content.replication.ts";
import { afterEach, expect, it, vi } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { setImmediate } from "node:timers/promises";
import {
  canonicalJson,
  decodeReplicaEvent,
  readSqlValue,
  sqlValue,
  nativeValue,
  readText,
  readResourceManifest,
} from "@tau/db-schema/replication";
import { standardReplicaCodecs } from "@tau/collaboration/replication";
import { sessionLogRecord, immutableJsonValueReplicaCodec } from "@tau/collaboration/replication";
import MAIN_SQL from "@tau/db-schema/schema/main.sql?raw";
import { auditMainReplicationCatalog } from "@tau/db-schema/main-replication";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { ReplicaResourceFiles } from "../../main/modules/database-replication/resource-files";
import { ReplicaStore } from "@tau/database-replication/store";
import WorkspacePreferencesTable from "../../main/modules/tables/workspace-preferences";
import { managedReplicaDatabase } from "../../main/modules/database-replication/managed";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { encodeUtf8, decodeUtf8 } from "@tau/database-replication/bytes";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { binding, namespace, exchange, visible } from "./fixture";
import type { ReplicaCheckpoint } from "@tau/db-schema/replication";
import { prepareContentContract } from "@tau/db-schema/content-contracts";
import { mainReplicaStoreOptions } from "@tau/database-replication/main/storage";
import { projectSessionLog, prepareSessionLog } from "@tau/database-replication/main/session-log";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { parseSessionFile } from "@tau/ai/session";

it("会话原件并行读取且乱序到达时仍按父子依赖重建，缺片不生成半份文件", async () => {
  // 大型旧库的会话恢复曾逐片等待公网往返，首次接收长时间停在后台重建。
  const payloads = new Map<string, Uint8Array>();
  const archive = (text: string) => {
    const bytes = encodeUtf8(text);
    const reference = `tau-resource:${createHash("sha256").update(bytes).digest("hex")}`;
    payloads.set(reference, bytes);
    return reference;
  };
  const header = {
    type: "session",
    version: 3,
    id: "parallel",
    timestamp: "2026-12-12T00:00:00Z",
    cwd: "",
  };
  const log: ReturnType<typeof sessionLogRecord> = {};
  const add = (
    kind: "header" | "entry" | "original",
    nativeId: string,
    parent: string | null,
    text: string
  ) => {
    const record = sessionLogRecord({
      session: "parallel",
      kind,
      nativeId,
      parent,
      links: {},
      blob: archive(text),
      assets: {},
      unverifiedAssets: [],
    });
    Object.assign(log, record);
    return Object.keys(record)[0];
  };
  const lines = [JSON.stringify(header)];
  add("header", "parallel", null, lines[0]);
  let parent: string | null = null;
  const expected = Array.from({ length: 8 }, (_, index) => ({
    type: "message",
    message: { role: "user", content: `message-${index}` },
  }));
  for (const [index, entry] of expected.entries()) {
    const line = JSON.stringify({
      ...entry,
      id: `native-${index}`,
      parentId: index ? `native-${index - 1}` : null,
      timestamp: "2026-12-12T00:00:00Z",
    });
    lines.push(line);
    parent = add("entry", `native-${index}`, parent, line);
  }
  add("original", "parallel", null, lines.join("\n") + "\n");
  const waiting: Array<() => void> = [];
  let released = false;
  const receiving = projectSessionLog("parallel", log, undefined, "", {
    check: () => undefined,
    read: async reference => {
      if (!released) await new Promise<void>(resolve => waiting.push(resolve));
      return payloads.get(reference);
    },
  });
  const overlapping = waiting.length;
  released = true;
  for (const release of waiting.reverse()) release();
  const bytes = await receiving;
  expect(overlapping).toBeGreaterThan(1);
  if (!bytes) throw new Error("会话文件未重建");
  const document = parseSessionFile(decodeUtf8(bytes));
  const messages = document.entries.filter(entry => entry.type === "message");
  expect(document.diagnostics).toEqual([]);
  expect(messages).toMatchObject(expected);
  expect(messages.map(entry => entry.parentId)).toEqual([
    null,
    ...messages.slice(0, -1).map(entry => entry.id),
  ]);
  const missing = Object.values(log).find(record => record.kind === "entry")?.blob;
  expect(
    await projectSessionLog("parallel", log, undefined, "", {
      check: () => undefined,
      read: async reference => (reference === missing ? undefined : payloads.get(reference)),
    })
  ).toBeUndefined();
  const unavailableHeader = Object.values(log).find(record => record.kind === "header")?.blob;
  expect(
    await projectSessionLog("parallel", log, undefined, "", {
      check: () => undefined,
      read: async reference => {
        if (reference === unavailableHeader) return undefined;
        if (reference === missing) throw new Error("后继原件暂时不可读");
        return payloads.get(reference);
      },
    })
  ).toBeUndefined();
});

const stores: ReplicaStore[] = [];
it.each(["native", "wasm"] as const)(
  "会话原字节与类型化拥有者跨端保全，同号分支及本机路径互不覆盖（%s）",
  async backend => {
    const directory = resolve("../../output/replica-business/session-records", randomUUID());
    mkdirSync(directory, { recursive: true });
    const wasm = await WasmReplicaRuntime.create();
    const codecs = {
      ...standardReplicaCodecs,
      "resource-manifest@1": immutableJsonValueReplicaCodec(value => {
        readResourceManifest(value, bytes => createHash("sha256").update(bytes).digest("hex"));
      }),
    };
    const headerText =
      '{"type":"session","version":3,"id":"session","timestamp":"2026-12-03T00:00:00Z","cwd":""}';
    const make = async (actor: string, checkpoint?: ReplicaCheckpoint) => {
      const driver =
        actor === "right" || backend === "wasm"
          ? wasm.open()
          : new ReplicaDriver({ nativeBinding: binding });
      driver.db.exec(MAIN_SQL);
      if (!checkpoint) {
        const path = join(directory, "header.json");
        writeFileSync(path, headerText);
        const files = new ReplicaResourceFiles(
          { driver, write: body => driver.db.transaction(() => body(driver.db))() },
          join(directory, "baseline")
        );
        const blob = await files.importFile(path, () => undefined);
        const header = sessionLogRecord({
          session: "session",
          nativeId: "session",
          kind: "header",
          parent: null,
          links: {},
          blob,
          assets: {},
          unverifiedAssets: [],
        });
        driver.db
          .prepare(
            "INSERT INTO chat_session(id,scope,session_file,create_time,update_time)VALUES('session','pdf-chat','session.jsonl',1,1)"
          )
          .run();
        for (const [id, material] of Object.entries(header))
          driver.db
            .prepare("INSERT INTO chat_session_records VALUES(?,?,?)")
            .run(id, "session", canonicalJson(material));
        const ancestorPath = join(directory, "ancestor.json");
        writeFileSync(
          ancestorPath,
          JSON.stringify({
            type: "message",
            id: "ancestor",
            parentId: null,
            timestamp: "2026-12-05T00:00:00Z",
            message: { role: "user", content: "共同历史" },
          })
        );
        const ancestor = sessionLogRecord({
          session: "session",
          kind: "entry",
          nativeId: "ancestor",
          parent: null,
          links: {},
          blob: await files.importFile(ancestorPath, () => undefined),
          assets: {},
          unverifiedAssets: [],
        });
        for (const [id, material] of Object.entries(ancestor))
          driver.db
            .prepare("INSERT INTO chat_session_records VALUES(?,?,?)")
            .run(id, "session", canonicalJson(material));
        const originalPath = join(directory, "original.jsonl");
        writeFileSync(originalPath, headerText + "\n" + readFileSync(ancestorPath, "utf8") + "\n");
        const original = sessionLogRecord({
          session: "session",
          kind: "original",
          nativeId: "session",
          parent: null,
          links: {},
          blob: await files.importFile(originalPath, () => undefined),
          assets: {},
          unverifiedAssets: [],
        });
        for (const [id, material] of Object.entries(original))
          driver.db
            .prepare("INSERT INTO chat_session_records VALUES(?,?,?)")
            .run(id, "session", canonicalJson(material));
      }
      const catalog = readReplicationCatalog(driver.db),
        audit = auditMainReplicationCatalog(catalog);
      const selected = new Set(["chat_session", "chat_session_records", "resource_blobs"]);
      const policies = Object.fromEntries(
        catalog.map(table => [
          table.name,
          selected.has(table.name)
            ? audit.policies[table.name]
            : ["chat_group", ...Object.values(chatSessionOwnerTables)].includes(table.name)
              ? { triggerRoles: audit.policies[table.name].triggerRoles }
              : { scope: "local" as const },
        ])
      );
      const store = await ReplicaStore.open(
        driver,
        { ...namespace, actor },
        policies,
        checkpoint,
        undefined,
        codecs,
        mainReplicaStoreOptions(policies, {})
      );
      stores.push(store);
      return store;
    };
    const left = await make("left"),
      right = await make("right", left.checkpoint());
    const ancestor = left.driver.db
      .prepare(
        "SELECT id FROM chat_session_records WHERE json_extract(material,'$.nativeId')='ancestor'"
      )
      .pluck()
      .get() as string;
    const baseline = new Set(left.logicalRows().map(row => `${row.ref.table}:${row.ref.key}`));
    const append = async (store: ReplicaStore, actor: string) => {
      const path = join(directory, `${actor}.json`);
      writeFileSync(
        path,
        JSON.stringify(
          actor === "right"
            ? {
                type: "context_edit",
                id: "same-short-id",
                parentId: "ancestor",
                targetId: "ancestor",
                replacement: null,
                timestamp: "2026-12-03T00:00:01Z",
              }
            : {
                type: "message",
                id: "same-short-id",
                parentId: "ancestor",
                timestamp: "2026-12-03T00:00:01Z",
                message: { role: "user", content: actor },
              }
        )
      );
      const files = new ReplicaResourceFiles(store, join(directory, actor));
      const blob = await files.importFile(path, () => undefined);
      const record = sessionLogRecord({
        session: "session",
        kind: "entry",
        nativeId: "same-short-id",
        parent: ancestor,
        links: actor === "right" ? { targetId: ancestor } : {},
        blob,
        assets: {},
        unverifiedAssets: [],
      });
      store.write(db => {
        for (const [id, material] of Object.entries(record))
          db.prepare("INSERT INTO chat_session_records VALUES(?,?,?)").run(
            id,
            "session",
            canonicalJson(material)
          );
      });
      return Object.keys(record)[0];
    };
    const l = await append(left, "left"),
      r = await append(right, "right");
    expect(l).not.toBe(r);
    for (const store of [left, right]) {
      for (const frame of store.frames()) {
        const event = decodeReplicaEvent(frame, store.profile, {
          maxBytes: 16 * 1024 * 1024,
          maxMutations: 1000,
          maxDependencies: 1000,
        });
        for (const mutation of event.mutations)
          expect(baseline.has(`${mutation.row.table}:${mutation.row.key}`)).toBe(false);
      }
    }
    await exchange(left, right, true);
    await exchange(right, left, true);
    await exchange(left, right, true);
    const entries = (store: ReplicaStore) =>
      (
        store.driver.db
          .prepare("SELECT id,material FROM chat_session_records ORDER BY id")
          .all() as {
          id: string;
          material: string;
        }[]
      ).filter(row => JSON.parse(row.material).kind === "entry");
    expect(entries(left).map(row => row.id)).toEqual([ancestor, l, r].sort());
    expect(entries(right)).toEqual(entries(left));
    const queue = left.frames().map(bytes => Buffer.from(bytes).toString("hex"));
    expect(() =>
      left.write(db => db.prepare("DELETE FROM chat_session_records WHERE id=?").run(l))
    ).toThrow();
    expect(() =>
      left.write(db =>
        db.prepare("UPDATE chat_session_records SET session_id='other' WHERE id=?").run(l)
      )
    ).toThrow();
    expect(left.frames().map(bytes => Buffer.from(bytes).toString("hex"))).toEqual(queue);
    expect(entries(right)).toEqual(entries(left));
    const history = entries(left);
    left.write(db => db.prepare("DELETE FROM chat_session WHERE id='session'").run());
    await exchange(left, right);
    for (const store of [left, right]) {
      expect(store.driver.db.prepare("SELECT id FROM chat_session").all()).toEqual([]);
      expect(entries(store)).toEqual(history);
    }
    left.write(db =>
      db
        .prepare(
          "INSERT INTO chat_session(id,scope,session_file,create_time,update_time)VALUES('session','pdf-chat','session.jsonl',1,1)"
        )
        .run()
    );
    await exchange(left, right);
    for (const store of [left, right]) {
      expect(store.driver.db.prepare("SELECT id FROM chat_session").pluck().all()).toEqual([
        "session",
      ]);
      expect(entries(store)).toEqual(history);
    }
    const originalPdf = left.write(
      db =>
        db.prepare("INSERT INTO pdfs(create_time,update_time,is_local)VALUES(101,1,1)").run()
          .lastInsertRowid
    );
    const otherPdf = right.write(
      db =>
        db.prepare("INSERT INTO pdfs(create_time,update_time,is_local)VALUES(202,1,1)").run()
          .lastInsertRowid
    );
    expect(originalPdf).toBe(otherPdf);
    const sourceGroup = left.write(
      db =>
        db.prepare("INSERT INTO chat_group(name,create_time,update_time)VALUES('source',1,1)").run()
          .lastInsertRowid
    );
    const targetGroup = right.write(
      db =>
        db.prepare("INSERT INTO chat_group(name,create_time,update_time)VALUES('target',1,1)").run()
          .lastInsertRowid
    );
    expect(sourceGroup).toBe(targetGroup);
    right.write(db =>
      db.exec("UPDATE chat_session SET cwd='/receiver/work',session_file='receiver.jsonl'")
    );
    left.write(db =>
      db
        .prepare(
          "UPDATE chat_session SET domain_ref=?,group_id=?,cwd='/source/work',session_file='source-only.jsonl' WHERE id='session'"
        )
        .run(String(originalPdf), sourceGroup)
    );
    await exchange(left, right, true);
    await exchange(right, left, true);
    const target = right.driver.db
      .prepare(
        "SELECT c.domain_ref,c.group_id,c.cwd,c.session_file,p.create_time,g.name FROM chat_session c JOIN pdfs p ON p.id=c.domain_ref JOIN chat_group g ON g.id=c.group_id WHERE c.id='session'"
      )
      .get() as {
      domain_ref: string;
      group_id: bigint;
      cwd: string;
      session_file: string;
      create_time: bigint;
      name: string;
    };
    expect(target.create_time).toBe(101n);
    expect(target.name).toBe("source");
    expect(target.domain_ref).not.toBe(String(otherPdf));
    expect(target.group_id).not.toBe(targetGroup);
    expect(target.cwd).toBe("/receiver/work");
    expect(target.session_file).toBe("receiver.jsonl");
    expect(left.driver.db.prepare("SELECT cwd,session_file FROM chat_session").get()).toEqual({
      cwd: "/source/work",
      session_file: "source-only.jsonl",
    });
    const fresh = await make("fresh", left.checkpoint());
    fresh.reconcile();
    expect(fresh.driver.db.prepare("SELECT cwd,session_file FROM chat_session").get()).toEqual({
      cwd: "",
      session_file: "session.jsonl",
    });
    const beforeLocal = left.driver.db
      .prepare("SELECT id,payload FROM replica_events ORDER BY id")
      .all();
    left.write(db =>
      db.exec("UPDATE chat_session SET cwd='/another/work',session_file='another.jsonl'")
    );
    expect(
      left.driver.db.prepare("SELECT id,payload FROM replica_events ORDER BY id").all()
    ).toEqual(beforeLocal);
    const beforeUnsafe = canonicalJson(left.logicalRows());
    expect(() =>
      left.write(db =>
        db.exec(
          "INSERT INTO chat_session(id,scope,session_file,create_time,update_time)VALUES('../escape','main-chat','',1,1)"
        )
      )
    ).toThrow("会话身份不能用作本机文件名");
    expect(canonicalJson(left.logicalRows())).toBe(beforeUnsafe);
    const log = Object.fromEntries(
      (
        left.driver.db
          .prepare("SELECT id,material FROM chat_session_records ORDER BY id")
          .all() as { id: string; material: string }[]
      ).map(row => [row.id, JSON.parse(row.material)])
    );
    const fileStores = [
      new ReplicaResourceFiles(left, join(directory, "baseline")),
      new ReplicaResourceFiles(left, join(directory, "left")),
      new ReplicaResourceFiles(right, join(directory, "right")),
    ];
    const read = async (reference: string) => {
      for (const files of fileStores) {
        const path = await files.resolve(reference);
        if (path) return readFileSync(path);
      }
      throw new Error("接收原字节未就绪");
    };
    const check = () => undefined;
    const branches: number[] = [];
    const received = await projectSessionLog("session", log, undefined, "/receiver/work", {
      read,
      check,
      onBranches: count => branches.push(count),
    });
    expect(branches.some(count => count > 0)).toBe(true);
    if (!received) throw new Error("接收SDK文件未生成");
    const sdkFile = join(directory, "received.jsonl");
    writeFileSync(sdkFile, received);
    const cold = SessionManager.open(sdkFile, directory);
    expect(cold.getCwd()).toBe("/receiver/work");
    expect(cold.getEntry(l)?.type).toBe("message");
    expect(cold.getEntry(r)).toMatchObject({ type: "context_edit", targetId: ancestor });
    expect(cold.getBranch().some(entry => entry.id === l || entry.id === r)).toBe(true);
    const local = Buffer.concat([
      Buffer.from(headerText + "\n"),
      await read(log[ancestor].blob),
      Buffer.from("\n"),
      await read(log[l].blob),
      Buffer.from("\n"),
    ]);
    const files = fileStores[0];
    const archive = async (bytes: Uint8Array) => {
      const path = join(directory, `capture-${randomUUID()}.json`);
      writeFileSync(path, bytes);
      return files.importFile(path, check);
    };
    const access = {
      original: async (): Promise<string> => {
        throw new Error("原件不可重复归档");
      },
      bytes: archive,
      resource: async (ref: string) => ref,
      read,
      check,
    };
    // 真实旧库冷重开曾逐行重写已具备原件的记录，产生数千笔无共享意图的本机捕获。
    const captured = await prepareSessionLog("session", local, canonicalJson(log), {
      ...access,
      bytes: async () => {
        throw new Error("未变原行不应重新写归档");
      },
    });
    expect(JSON.parse(captured)).toEqual(log);
    expect(
      JSON.parse(
        await prepareSessionLog("session", local, captured, {
          ...access,
          read: async reference => {
            if (reference === log[ancestor].blob) throw new Error("旧原行暂不可读");
            return read(reference);
          },
        })
      )
    ).toEqual(log);
    const merged = await projectSessionLog("session", JSON.parse(captured), local, "", {
      read,
      check,
    });
    if (!merged) throw new Error("本机分支接收未完成");
    expect(Buffer.from(merged).subarray(0, local.length)).toEqual(local);
    writeFileSync(sdkFile, merged);
    const sdk = SessionManager.open(sdkFile, directory);
    expect(sdk.getBranch().some(entry => entry.id === "same-short-id")).toBe(true);
    expect(sdk.getBranch().some(entry => entry.id === r)).toBe(false);
    expect(sdk.getEntry(r)).toMatchObject({ type: "context_edit", targetId: "ancestor" });
    expect(new Set(sdk.getEntries().map(entry => entry.id)).size).toBe(sdk.getEntries().length);
    expect(JSON.parse(await prepareSessionLog("session", merged, captured, access))).toEqual(
      JSON.parse(captured)
    );
    const nativeId = sdk.appendMessage({
      role: "user",
      content: "接收后继续输入",
      timestamp: Date.now(),
    });
    const appended = JSON.parse(
      await prepareSessionLog("session", readFileSync(sdkFile), captured, access)
    );
    const changed = Object.keys(appended).filter(id => !Object.hasOwn(JSON.parse(captured), id));
    expect(changed.map(id => appended[id].nativeId)).toEqual([nativeId]);
    expect(appended[changed[0]].parent).toBe(l);
    const corrupt = new TextDecoder()
      .decode(merged)
      .split("\n")
      .map(line => {
        if (!line) return line;
        const entry = JSON.parse(line);
        return entry.id === r
          ? JSON.stringify({ ...entry, replacement: { role: "user", content: "伪造" } })
          : line;
      })
      .join("\n");
    await expect(
      prepareSessionLog("session", new TextEncoder().encode(corrupt), captured, access)
    ).rejects.toThrow("投影与原件矛盾");
    expect(
      await projectSessionLog("session", log, undefined, "", { read: async () => undefined, check })
    ).toBeUndefined();
    const withoutOriginal = Object.fromEntries(
      Object.entries(log).filter(([, record]) => record.kind !== "original")
    );
    expect(
      await projectSessionLog("session", withoutOriginal, undefined, "", { read, check })
    ).toBeUndefined();
    await expect(
      prepareSessionLog("session", merged, canonicalJson(withoutOriginal), access)
    ).rejects.toThrow("原始材料尚未到齐");
    const successorText = JSON.stringify({
      type: "message",
      id: "remote-next",
      parentId: "same-short-id",
      timestamp: "2026-12-04T01:00:00Z",
      message: { role: "user", content: "远端唯一后继" },
    });
    const successor = sessionLogRecord({
      session: "session",
      kind: "entry",
      nativeId: "remote-next",
      parent: l,
      links: {},
      blob: await archive(new TextEncoder().encode(successorText)),
      assets: {},
      unverifiedAssets: [],
    });
    const extendedLog = { ...JSON.parse(captured), ...successor };
    const successorId = Object.keys(successor)[0];
    const advanced = await projectSessionLog("session", extendedLog, local, "", { read, check });
    if (!advanced) throw new Error("唯一后继未接收");
    writeFileSync(sdkFile, advanced);
    expect(
      SessionManager.open(sdkFile, directory)
        .getBranch()
        .some(entry => entry.id === successorId)
    ).toBe(true);
    expect(
      JSON.parse(await prepareSessionLog("session", advanced, canonicalJson(extendedLog), access))
    ).toEqual(extendedLog);
    const rootText = JSON.stringify({
      type: "message",
      id: "other-root",
      parentId: null,
      timestamp: "2026-12-04T00:00:00Z",
      message: { role: "user", content: "并发根" },
    });
    const rootLog = {
      ...JSON.parse(captured),
      ...sessionLogRecord({
        session: "session",
        kind: "entry",
        nativeId: "other-root",
        parent: null,
        links: {},
        blob: await archive(new TextEncoder().encode(rootText)),
        assets: {},
        unverifiedAssets: [],
      }),
    };
    const root = await projectSessionLog(
      "session",
      rootLog,
      new TextEncoder().encode(headerText + "\n"),
      "",
      { read, check }
    );
    if (!root) throw new Error("文件头位置未保留");
    writeFileSync(sdkFile, root);
    const rootSdk = SessionManager.open(sdkFile, directory);
    const rootId = rootSdk.appendMessage({
      role: "user",
      content: "新的根分支",
      timestamp: Date.now(),
    });
    const rootCaptured = JSON.parse(
      await prepareSessionLog("session", readFileSync(sdkFile), canonicalJson(rootLog), access)
    );
    const rootAdded = Object.keys(rootCaptured).filter(id => !Object.hasOwn(rootLog, id));
    expect(rootAdded.map(id => rootCaptured[id].nativeId)).toEqual([rootId]);
    expect(rootCaptured[rootAdded[0]].parent).toBeNull();
    const body = left.write(
      db =>
        db.prepare("INSERT INTO contents(create_time,update_time,content)VALUES(701,1,'[]')").run()
          .lastInsertRowid
    );
    const unrelated = right.write(
      db =>
        db.prepare("INSERT INTO contents(create_time,update_time,content)VALUES(702,1,'[]')").run()
          .lastInsertRowid
    );
    expect(body).toBe(unrelated);
    left.write(db => {
      db.prepare(
        "INSERT INTO chat_session(id,scope,domain_ref,session_file,create_time,update_time)VALUES('nearby','content-chat',?,'nearby.jsonl',1,1)"
      ).run(`content:${body}`);
      db.exec(
        "INSERT INTO chat_session(id,scope,session_file,create_time,update_time)VALUES('ordinary','main-chat','ordinary.jsonl',1,1)"
      );
    });
    await exchange(left, right, true);
    await exchange(right, left, true);
    const nearby = right.driver.db
      .prepare(
        "SELECT s.domain_ref,c.create_time FROM chat_session s JOIN contents c ON s.domain_ref='content:'||CAST(c.id AS TEXT) WHERE s.id='nearby'"
      )
      .get() as { domain_ref: string; create_time: bigint };
    expect(nearby.create_time).toBe(701n);
    expect(nearby.domain_ref).not.toBe(`content:${unrelated}`);
    expect(
      right.driver.db.prepare("SELECT scope,domain_ref FROM chat_session WHERE id='ordinary'").get()
    ).toEqual({ scope: "main-chat", domain_ref: null });
  }
);
it("内联笔记并发新增不互相覆盖，同条笔记的正文与契约共同竞争，附件按声明持有", async () => {
  const paragraph = await prepareContentContract("tau.paragraph", {
      type: "paragraph",
      dataVersion: 1,
      kind: "block",
    }),
    image = await prepareContentContract("tau.image", {
      type: "image",
      dataVersion: 1,
      kind: "block",
      isVoid: true,
      resources: [{ path: "url", kind: "image" }],
    }),
    codec = standardReplicaCodecs["inline-notes@1"],
    context = (actor: string, sequence = "1") => ({
      actor,
      event: `${actor}#${sequence}`,
      clock: sequence,
      sequence,
    }),
    text = (id: string) => ({
      id,
      note: [{ type: "paragraph", tauContract: paragraph.id, children: [{ text: id }] }],
      contracts: { [paragraph.id]: paragraph.contract },
    }),
    photo = (id: string, reference: string) => ({
      id,
      note: [
        {
          type: "image",
          tauContract: image.id,
          url: reference,
          untyped: "/private/untyped-is-not-an-attachment",
          children: [{ text: "" }],
        },
      ],
      contracts: { [image.id]: image.contract },
    }),
    before = codec.fromSql([sqlValue("[]")], undefined, context("baseline")),
    a = codec.merge(
      before,
      codec.fromSql([sqlValue(JSON.stringify([text("a")]))], before, context("a"))
    ),
    b = codec.merge(
      before,
      codec.fromSql([sqlValue(JSON.stringify([text("b")]))], before, context("b"))
    ),
    merged = codec.merge(a, b);
  const read = (value: typeof merged) => {
    const sql = codec.toSql(value)[0];
    if (sql.kind !== "text") throw new Error("笔记不是文本");
    return JSON.parse(sql.value) as ReturnType<typeof text>[];
  };
  expect(
    read(merged)
      .map(note => note.id)
      .sort()
  ).toEqual(["a", "b"]);
  expect(read(codec.merge(b, a))).toEqual(read(merged));
  const reference = `tau-resource:${"a".repeat(64)}`,
    changed = codec.merge(
      merged,
      codec.fromSql(
        [sqlValue(JSON.stringify([photo("a", reference), text("b")]))],
        merged,
        context("a", "2")
      )
    ),
    concurrent = codec.merge(
      merged,
      codec.fromSql(
        [sqlValue(JSON.stringify([text("a"), photo("b", reference)]))],
        merged,
        context("b", "2")
      )
    ),
    final = codec.merge(changed, concurrent);
  expect(read(final).map(note => note.note[0].type)).toEqual(["image", "image"]);
  expect(codec.references?.(final)).toEqual([
    {
      required: true,
      target: {
        table: "resource_blobs",
        birth: "keyed",
        key: canonicalJson([["id", { kind: "values", values: [sqlValue("a".repeat(64))] }]]),
      },
    },
  ]);
  for (const values of [
    [photo("x", "/tmp/local.png")],
    [{ id: "x", note: [{ type: "image", url: reference, children: [{ text: "" }] }] }],
    [text("x"), text("x")],
  ])
    expect(() =>
      codec.fromSql([sqlValue(JSON.stringify(values))], undefined, context("bad"))
    ).toThrow();
  expect(read(codec.merge(final, final))).toEqual(read(final));
});
it("区域截图保留完整载荷和空值，拒绝未保全的路径并从规范引用声明资源依赖", () => {
  const codec = standardReplicaCodecs["area-capture@1"],
    context = { actor: "a", event: "a#1", clock: "1", sequence: "1" },
    value = {
      captureUrl: `tau-resource:${"b".repeat(64)}`,
      rect: { x: 0, y: 1, width: 2, height: 3 },
      pageIndex: 0,
      extension: { unchanged: true },
    },
    field = codec.fromSql([sqlValue(JSON.stringify(value))], undefined, context);
  expect(codec.toSql(field)).toEqual([sqlValue(canonicalJson(value))]);
  expect(codec.references?.(field)?.map(reference => reference.target.table)).toEqual([
    "resource_blobs",
  ]);
  const empty = codec.fromSql([sqlValue(null)], undefined, context);
  expect(codec.toSql(empty)).toEqual([sqlValue(null)]);
  expect(codec.references?.(empty)).toEqual([]);
  expect(() =>
    codec.fromSql(
      [sqlValue(JSON.stringify({ ...value, captureUrl: "/tmp/local.png" }))],
      undefined,
      context
    )
  ).toThrow();
});
it("文件来源按一个版本合并，引用从实际资源读取且拒绝本机地址", () => {
  const codec = standardReplicaCodecs["resource-source@1"];
  const original = [sqlValue(`tau-resource:${"a".repeat(64)}`), sqlValue(1n), sqlValue(null)];
  const changed = [
    sqlValue(`tau-resource:${"b".repeat(64)}`),
    sqlValue(0n),
    sqlValue("https://example.test/other.pdf"),
  ];
  const before = codec.fromSql(original, undefined, {
    actor: "a",
    event: "a#1",
    clock: "1",
    sequence: "1",
  });
  const after = codec.fromSql(changed, before, {
    actor: "b",
    event: "b#1",
    clock: "1",
    sequence: "1",
  });
  expect(codec.toSql(codec.merge(before, after))).toEqual(changed);
  expect(codec.toSql(codec.merge(after, before))).toEqual(changed);
  expect(codec.toSql(codec.merge(before, before))).toEqual(original);
  expect(codec.references?.(after)).toEqual([
    {
      required: true,
      target: {
        table: "resource_blobs",
        birth: "keyed",
        key: canonicalJson([["id", { kind: "values", values: [sqlValue("b".repeat(64))] }]]),
      },
    },
  ]);
  for (const reference of [
    "/tmp/original.pdf",
    "~/.editor/resources/original.pdf",
    "https://example.test/original.pdf",
    "tau-resource:damaged",
    "",
  ]) {
    expect(() =>
      codec.fromSql([sqlValue(reference), ...original.slice(1)], before, {
        actor: "a",
        event: "a#2",
        clock: "2",
        sequence: "2",
      })
    ).toThrow();
  }
  expect(codec.toSql(before)).toEqual(original);
});
it("共享UTF8编解码保留BOM和子视图，损坏字节的替代规则与原生Buffer一致", () => {
  const text = "\ufeff中文😀\0line\n",
    encoded = encodeUtf8(text),
    padded = new Uint8Array(encoded.length + 2);
  padded.set(encoded, 1);
  expect(Uint8Array.from(encoded)).toEqual(Uint8Array.from(Buffer.from(text)));
  expect(decodeUtf8(padded.subarray(1, padded.length - 1))).toBe(text);
  expect(decodeUtf8(new Uint8Array())).toBe("");
  for (const bytes of [
    [0xc0, 0xaf],
    [0xe0, 0x80, 0x80],
    [0xe1, 0x80],
    [0xf4, 0x90, 0x80, 0x80],
  ])
    expect(decodeUtf8(Uint8Array.from(bytes))).toBe(Buffer.from(bytes).toString("utf8"));
});
it("二进制规范编码与原生十六进制一致，子视图不包含外围字节且全部字节能往返", () => {
  const original = Uint8Array.from({ length: 256 }, (_, index) => index),
    padded = new Uint8Array(258);
  padded[0] = 123;
  padded.set(original, 1);
  padded[257] = 234;
  for (const value of [new Uint8Array(), original, padded.subarray(1, 257)]) {
    const encoded = sqlValue(value);
    expect(encoded.kind).toBe("blob");
    if (encoded.kind !== "blob") throw new Error("binary value was not encoded as blob");
    expect(encoded.value).toBe(Buffer.from(value).toString("hex"));
    expect(nativeValue(readSqlValue(encoded))).toEqual(value);
  }
  const encoded = sqlValue(original),
    decoded = nativeValue(encoded);
  if (!(decoded instanceof Uint8Array)) throw new Error("binary value did not decode as bytes");
  decoded.fill(99);
  expect(nativeValue(encoded)).toEqual(original);
});
it("历史压缩不制造业务事件，交换和重开保留原件，损坏与伪造长度拒绝进入复制", async () => {
  const raw = Buffer.from("原件与附件清单不能随物理压缩改变。".repeat(2000)),
    header = Buffer.alloc(36);
  header.writeUInt32LE(raw.length, 0);
  createHash("sha256").update(raw).digest().copy(header, 4);
  const encoded = Buffer.concat([header, gzipSync(raw)]),
    codec = standardReplicaCodecs["history-payload@1"],
    sql = [sqlValue(raw), sqlValue("raw")];
  expect(codec.normalizeSql?.([sqlValue(encoded), sqlValue("gzip-v1")])).toEqual(sql);
  // 原生编码允许多个 GZIP 成员，浏览器必须校验每个成员而不只校验最终原件。
  const multi = Buffer.concat([
    header,
    gzipSync(raw.subarray(0, 1000)),
    gzipSync(raw.subarray(1000)),
  ]);
  expect(codec.normalizeSql?.([sqlValue(multi), sqlValue("gzip-v1")])).toEqual(sql);
  for (const index of [4, 36, encoded.length - 8, encoded.length - 4]) {
    const damaged = Buffer.from(encoded);
    damaged[index] ^= 0xff;
    expect(() => codec.normalizeSql?.([sqlValue(damaged), sqlValue("gzip-v1")])).toThrow();
  }
  for (const size of [1, 8 * 1024 * 1024 + 1]) {
    const forged = Buffer.from(encoded);
    forged.writeUInt32LE(size, 0);
    expect(() => codec.normalizeSql?.([sqlValue(forged), sqlValue("gzip-v1")])).toThrow();
  }
  expect(() => codec.normalizeSql?.([sqlValue(encoded), sqlValue("future")])).toThrow();
  const directory = resolve(
    "../../output/replica-business/history-compression-codec",
    randomUUID()
  );
  mkdirSync(directory, { recursive: true });
  const wasm = await WasmReplicaRuntime.create();
  const make = async (actor: string, checkpoint?: ReplicaCheckpoint) => {
    const driver =
      actor === "right"
        ? wasm.open()
        : new ReplicaDriver({ nativeBinding: binding }, join(directory, actor + ".db"));
    driver.db.exec(
      "CREATE TABLE IF NOT EXISTS archive(id TEXT PRIMARY KEY NOT NULL,state BLOB,payload_codec TEXT NOT NULL DEFAULT 'raw')"
    );
    const store = await ReplicaStore.open(
      driver,
      { ...namespace, actor },
      {
        archive: {
          codecGroups: [{ columns: ["state", "payload_codec"], codec: "history-payload@1" }],
        },
      },
      checkpoint,
      undefined,
      standardReplicaCodecs
    );
    stores.push(store);
    return store;
  };
  const left = await make("left"),
    right = await make("right", left.checkpoint());
  left.write(db => db.prepare("INSERT INTO archive(id,state)VALUES('version',?)").run(raw));
  const events = left.frames();
  left.write(db => db.prepare("UPDATE archive SET state=?,payload_codec='gzip-v1'").run(encoded));
  expect(left.frames().map(bytes => createHash("sha256").update(bytes).digest("hex"))).toEqual(
    events.map(bytes => createHash("sha256").update(bytes).digest("hex"))
  );
  await exchange(left, right);
  expect(right.driver.db.prepare("SELECT state,payload_codec FROM archive").get()).toEqual({
    state: raw,
    payload_codec: "raw",
  });
  left.close();
  stores.splice(stores.indexOf(left), 1);
  const reopened = await make("left");
  expect(reopened.frames()).toEqual(events);
  expect(
    codec.normalizeSql?.([
      sqlValue(reopened.driver.db.prepare("SELECT state FROM archive").pluck().get() as Buffer),
      sqlValue(
        reopened.driver.db.prepare("SELECT payload_codec FROM archive").pluck().get() as string
      ),
    ])
  ).toEqual(sql);
});
it("自然槽位首次并发增加从零计数，共同基线的已有次数只计一次，时间按最大整数合并", async () => {
  const make = async (actor: string, checkpoint?: ReplicaCheckpoint, initial = 0n) => {
    const driver = new ReplicaDriver({ nativeBinding: binding });
    driver.db.exec(
      "CREATE TABLE visits(subject TEXT PRIMARY KEY NOT NULL,count INTEGER NOT NULL,time INTEGER NOT NULL)"
    );
    if (initial > 0n) driver.db.prepare("INSERT INTO visits VALUES('existing',?,100)").run(initial);
    const store = await ReplicaStore.open(
      driver,
      { ...namespace, actor },
      { visits: { codecs: { count: "counter-zero@1", time: "max-integer@1" } } },
      checkpoint,
      undefined,
      standardReplicaCodecs
    );
    stores.push(store);
    return store;
  };
  const left = await make("a", undefined, 7n),
    right = await make("b", left.checkpoint());
  for (const store of [left, right])
    store.write(db => {
      db.prepare("INSERT INTO visits VALUES('new',1,?)").run(
        store === left ? 9007199254740993n : 3n
      );
      db.exec("UPDATE visits SET count=count+1 WHERE subject='existing'");
    });
  left.write(db => db.exec("UPDATE visits SET time=9007199254740994 WHERE subject='new'"));
  right.write(db => db.exec("UPDATE visits SET time=4 WHERE subject='new'"));
  await exchange(left, right);
  await exchange(right, left);
  for (const store of [left, right])
    expect(
      store.driver.db.prepare("SELECT subject,count,time FROM visits ORDER BY subject").all()
    ).toEqual([
      { subject: "existing", count: 9n, time: 100n },
      { subject: "new", count: 2n, time: 9007199254740994n },
    ]);
});
it("番茄钟时间计划的格式往返保留空值和片段，拒绝重复身份、无效时间及额外数据", () => {
  const codec = standardReplicaCodecs["pomodoro-plan@1"];
  if (!codec) throw new Error("时间计划类型未装配");
  const span = {
    eventId: "9007199254740993",
    startDate: 0,
    endDate: null,
    startTime: 30,
    endTime: 45,
  };
  for (const sql of [
    sqlValue(null),
    sqlValue(JSON.stringify([])),
    sqlValue(JSON.stringify([span])),
  ]) {
    const encoded = codec.fromSql([sql], undefined, {
      actor: "a",
      event: "a#1",
      clock: "1",
      sequence: "1",
    });
    expect(codec.toSql(encoded)).toEqual(codec.normalizeSql?.([sql]));
  }
  for (const value of [
    [{ ...span, endTime: 1440 }],
    [{ ...span, startTime: 46 }],
    [span, { ...span, startDate: 86400000 }],
    [{ ...span, eventId: null }],
    [
      { ...span, eventId: 1 },
      { ...span, eventId: "1", startDate: 86400000 },
    ],
    [{ ...span, endDate: 86400000 }],
    [{ ...span, unknown: true }],
  ])
    expect(() =>
      codec.fromSql([sqlValue(JSON.stringify(value))], undefined, {
        actor: "a",
        event: "a#2",
        clock: "2",
        sequence: "2",
      })
    ).toThrow();
});
it.each(["\ud800", "\udc00", "left\ud800right"])(
  "未配对代理项 %j 不能通过标识或 SQLite TEXT 编码进入原生绑定",
  text => {
    expect(() => sqlValue(text)).toThrow("Unicode");
    expect(() => readSqlValue({ kind: "text", value: text })).toThrow("Unicode");
    expect(() => readText(text)).toThrow("Unicode");
  }
);
async function replica(
  checkpoint?: ReplicaCheckpoint,
  bodyCodec = "yjs-text@2",
  filename = ":memory:",
  actor: string = randomUUID()
) {
  const driver = new ReplicaDriver({ nativeBinding: binding }, filename);
  driver.db.exec(
    "CREATE TABLE IF NOT EXISTS data(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT NOT NULL,body TEXT NOT NULL,visits INTEGER NOT NULL DEFAULT 0,tags TEXT NOT NULL DEFAULT '[]')"
  );
  const store = await ReplicaStore.open(
    driver,
    { ...namespace, actor },
    { data: { codecs: { body: bodyCodec, visits: "counter@1", tags: "set@1" } } },
    checkpoint,
    undefined,
    standardReplicaCodecs
  );
  stores.push(store);
  return store;
}
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

it.runIf(process.env.TAU_OBJECT_REGISTER_STRESS === "1")(
  "对象属性增量在128份状态并发、乱序、回滚和重开后保留完成与改期两个意图",
  async () => {
    const directory = resolve(
      "../../output/replica-business/object-register-pressure",
      randomUUID()
    );
    mkdirSync(directory, { recursive: true });
    const left = await replica(undefined, "task-occurrence@1", join(directory, "left.db"), "left"),
      checkpoint = left.checkpoint();
    let right = await replica(
      checkpoint,
      "task-occurrence@1",
      join(directory, "right.db"),
      "right"
    );
    const third = await replica(
      checkpoint,
      "task-occurrence@1",
      join(directory, "third.db"),
      "third"
    );
    left.write(db => {
      const insert = db.prepare("INSERT INTO data(title,body)VALUES(?,?)");
      for (let at = 0; at < 128; at++)
        insert.run(`item-${at}`, JSON.stringify({ completedAt: null, skipped: false }));
    });
    await exchange(left, right);
    await exchange(left, third);
    for (let at = 0; at < 128; at++) {
      if (at % 16 === 0) await setImmediate();
      left.write(db =>
        db
          .prepare(
            "UPDATE data SET body=json_set(body,'$.completedAt',?,'$.skipped',json('false')) WHERE title=?"
          )
          .run(at + 1, `item-${at}`)
      );
      right.write(db =>
        db
          .prepare("UPDATE data SET body=json_set(body,'$.scheduledAt',?) WHERE title=?")
          .run(`2026-10-${String((at % 28) + 1).padStart(2, "0")}`, `item-${at}`)
      );
    }
    const actorFrames = (store: ReplicaStore, actor: string) =>
      store.frames().filter(bytes => {
        const event = decodeReplicaEvent(bytes, store.profile, {
          maxBytes: 16 * 1024 * 1024,
          maxMutations: 100000,
          maxDependencies: 100000,
        });
        return event.actor === actor && (actor !== "left" || event.sequence !== "1");
      });
    const leftFrames = actorFrames(left, "left"),
      rightFrames = actorFrames(right, "right");
    let rollbacks = 0,
      duplicates = 0;
    const transfer = async (target: ReplicaStore, frames: readonly Uint8Array[]) => {
      for (const [at, frame] of frames.entries()) {
        if (at % 8 === 0) await setImmediate();
        expect(await target.receive(frame)).toBe("known");
        if (at % 7 === 0) {
          expect(await target.receive(frame)).toBe("known");
          duplicates++;
        }
        if (at % 23 === 0) {
          const plan = target.prepare(),
            before = canonicalJson(target.logicalRows()),
            apply = target.driver.applyVerified.bind(target.driver);
          const fault = vi
            .spyOn(target.driver, "applyVerified")
            .mockImplementationOnce((...args) => {
              apply(...args);
              throw new Error("object-after-apply");
            });
          try {
            expect(() => target.commit(plan)).toThrow("object-after-apply");
            rollbacks++;
          } finally {
            fault.mockRestore();
          }
          expect(canonicalJson(target.logicalRows())).toBe(before);
        }
        target.reconcile();
      }
    };
    await transfer(left, [...rightFrames].reverse());
    await transfer(right, leftFrames);
    await transfer(third, [...leftFrames, ...rightFrames].reverse());
    right.close();
    right = await replica(undefined, "task-occurrence@1", join(directory, "right.db"), "right");
    right.reconcile();
    for (const store of [left, right, third]) {
      expect(canonicalJson(store.logicalRows())).toBe(canonicalJson(left.logicalRows()));
      expect(store.outcomes()).toEqual(left.outcomes());
      for (let at = 0; at < 128; at++) {
        const state = JSON.parse(
          String(
            store.driver.db.prepare("SELECT body FROM data WHERE title=?").pluck().get(`item-${at}`)
          )
        );
        expect(state).toEqual({
          completedAt: at + 1,
          skipped: false,
          scheduledAt: `2026-10-${String((at % 28) + 1).padStart(2, "0")}`,
        });
      }
      expect(store.driver.db.pragma("integrity_check", { simple: true })).toBe("ok");
      expect(store.driver.db.pragma("foreign_key_check")).toEqual([]);
    }
    const summary = {
      directory,
      states: 128,
      independentConcurrentWrites: 256,
      postApplyRollbacks: rollbacks,
      duplicateReceipts: duplicates,
      restarts: 1,
      peers: 3,
      fullVersionsEqual: true,
      scope:
        "real SQLite object property delta codec and merge, synthetic occurrence states, no complete Tau library or phone activation",
      fullObjectiveComplete: false,
    };
    writeFileSync(join(directory, "summary.json"), JSON.stringify(summary, null, 2));
    writeFileSync(
      "../../output/replica-business/object-register-pressure-latest.json",
      JSON.stringify(summary, null, 2)
    );
  },
  180000
);

it("普通 SQL 文本修改在同一共享结构上保留两端插入与删除", async () => {
  const left = await replica(),
    right = await replica(left.checkpoint());
  left.write(db => db.prepare("INSERT INTO data(title,body)VALUES('文档','共同底稿')").run());
  await exchange(left, right);
  left.write(db => db.prepare("UPDATE data SET body='左共同底稿' WHERE id=1").run());
  right.write(db => db.prepare("UPDATE data SET body='共同底稿右' WHERE id=1").run());
  await exchange(left, right, true);
  await exchange(right, left, true);
  for (const store of [left, right])
    expect(store.driver.db.prepare("SELECT body FROM data").get()).toEqual({
      body: "左共同底稿右",
    });
  expect(visible(left)).toEqual(visible(right));
  left.write(db => db.prepare("UPDATE data SET body='共同底稿右' WHERE id=1").run());
  await exchange(left, right);
  expect(right.driver.db.prepare("SELECT body FROM data").pluck().get()).toBe("共同底稿右");
});

it("并发计数增减保留双方贡献且不会把绝对值覆盖为单端结果", async () => {
  const left = await replica(),
    right = await replica(left.checkpoint());
  left.write(db => db.prepare("INSERT INTO data(title,body,visits)VALUES('计数','',10)").run());
  await exchange(left, right);
  left.write(db => db.prepare("UPDATE data SET visits=visits+3 WHERE id=1").run());
  right.write(db => db.prepare("UPDATE data SET visits=visits-2 WHERE id=1").run());
  await exchange(left, right);
  await exchange(right, left);
  for (const store of [left, right])
    expect(store.driver.db.prepare("SELECT visits FROM data").pluck().get()).toBe(11n);
  expect(visible(left)).toEqual(visible(right));
});

it("旧NULL标签按空集合接纳，清空只移除已观察项并保留另一端新标签", () => {
  const codec = standardReplicaCodecs["set@1"];
  const context = (actor: string, sequence: string) => ({
    actor,
    event: `${actor}#${sequence}`,
    clock: sequence,
    sequence,
  });
  const empty = codec.fromSql([sqlValue(null)], undefined, context("a", "1"));
  const value = (state: Parameters<typeof codec.toSql>[0]) =>
    JSON.parse(String(nativeValue(codec.toSql(state)[0])));
  expect(value(empty)).toEqual([]);
  const before = codec.fromSql([sqlValue('["旧"]')], empty, context("a", "2"));
  const cleared = codec.fromSql([sqlValue(null)], before, context("a", "3"));
  const added = codec.fromSql([sqlValue('["旧","新"]')], before, context("b", "3"));
  expect(value(codec.merge(cleared, added))).toEqual(["新"]);
  expect(value(codec.merge(added, cleared))).toEqual(["新"]);
  expect(codec.normalizeSql?.([sqlValue(null)])).toEqual(codec.toSql(empty));
});

it("集合并发添加与观察删除合并，不依赖 JSON 数组顺序", async () => {
  const left = await replica(),
    right = await replica(left.checkpoint());
  left.write(db =>
    db.prepare("INSERT INTO data(title,body,tags)VALUES('标签','',?)").run('["基础","旧"]')
  );
  await exchange(left, right);
  left.write(db => db.prepare("UPDATE data SET tags=? WHERE id=1").run('["基础","左"]'));
  right.write(db => db.prepare("UPDATE data SET tags=? WHERE id=1").run('["右","基础","旧"]'));
  await exchange(left, right);
  await exchange(right, left);
  for (const store of [left, right])
    expect(
      JSON.parse(String(store.driver.db.prepare("SELECT tags FROM data").pluck().get())).sort()
    ).toEqual(["右", "基础", "左"].sort());
  expect(visible(left)).toEqual(visible(right));
});

it("已有长正文的单字修改只发送新结构，乱序先收到增量时等待原始基线", async () => {
  const left = await replica(),
    right = await replica(left.checkpoint());
  const baseline = Array.from({ length: 6000 }, (_, index) =>
    String.fromCharCode(0x4e00 + (index % 20000))
  ).join("");
  left.write(db => db.prepare("INSERT INTO data(title,body)VALUES('长正文',?)").run(baseline));
  left.write(db => db.prepare("UPDATE data SET body=?").run(baseline + "增"));
  const [creation, edit] = left.frames();
  if (!creation || !edit) throw new Error("缺少正文增量");
  expect(edit.byteLength).toBeLessThan(Buffer.byteLength(baseline));
  await right.receive(edit);
  right.reconcile();
  expect(right.driver.db.prepare("SELECT count(*) FROM data").pluck().get()).toBe(0n);
  expect(right.outcomes().map(outcome => outcome.status)).toEqual(["waiting"]);
  await right.receive(creation);
  right.reconcile();
  expect(right.driver.db.prepare("SELECT body FROM data").pluck().get()).toBe(baseline + "增");
});

it("表格记录按稳定行和字段合并，并发单元格都保留，删除不被旧编辑复活且可明确重新添加", async () => {
  const left = await replica(undefined, "record-list@1"),
    right = await replica(left.checkpoint(), "record-list@1");
  const initial = [
    { id: "r1", a: "原文", b: 1 },
    { id: "r2", a: "第二行", b: 2 },
  ];
  left.write(db =>
    db.prepare("INSERT INTO data(title,body)VALUES('表格',?)").run(JSON.stringify(initial))
  );
  await exchange(left, right);
  left.write(db =>
    db
      .prepare("UPDATE data SET body=?")
      .run(JSON.stringify([{ ...initial[0], a: "左侧单元格" }, initial[1]]))
  );
  right.write(db =>
    db.prepare("UPDATE data SET body=?").run(JSON.stringify([{ ...initial[0], b: 9 }, initial[1]]))
  );
  await exchange(left, right);
  await exchange(right, left);
  const read = (store: ReplicaStore) =>
    JSON.parse(
      String(store.driver.db.prepare("SELECT body FROM data").pluck().get())
    ) as typeof initial;
  expect(read(left).find(row => row.id === "r1")).toEqual({ id: "r1", a: "左侧单元格", b: 9 });
  const common = read(left);
  left.write(db =>
    db.prepare("UPDATE data SET body=?").run(JSON.stringify(common.filter(row => row.id !== "r2")))
  );
  right.write(db =>
    db
      .prepare("UPDATE data SET body=?")
      .run(JSON.stringify(common.map(row => (row.id === "r2" ? { ...row, a: "离线旧编辑" } : row))))
  );
  await exchange(left, right);
  await exchange(right, left);
  expect(read(left).map(row => row.id)).toEqual(["r1"]);
  expect(read(right)).toEqual(read(left));
  right.write(db =>
    db
      .prepare("UPDATE data SET body=?")
      .run(JSON.stringify([{ id: "r2", a: "明确恢复", b: 3 }, ...read(right)]))
  );
  await exchange(right, left);
  expect(read(left)).toEqual(read(right));
  expect(read(left)[0]).toEqual({ id: "r2", a: "明确恢复", b: 3 });
});

it("表格记录同时移动和新增后顺序收敛，记录标识不重复也不丢失", async () => {
  const left = await replica(undefined, "record-list@1"),
    right = await replica(left.checkpoint(), "record-list@1");
  const initial = [
    { id: "a", value: 1 },
    { id: "b", value: 2 },
    { id: "c", value: 3 },
  ];
  left.write(db =>
    db.prepare("INSERT INTO data(title,body)VALUES('排序',?)").run(JSON.stringify(initial))
  );
  await exchange(left, right);
  left.write(db =>
    db
      .prepare("UPDATE data SET body=?")
      .run(JSON.stringify([initial[2], initial[0], initial[1], { id: "left", value: 4 }]))
  );
  right.write(db =>
    db
      .prepare("UPDATE data SET body=?")
      .run(JSON.stringify([initial[1], initial[2], initial[0], { id: "right", value: 5 }]))
  );
  await exchange(left, right);
  await exchange(right, left);
  const read = (store: ReplicaStore) =>
    JSON.parse(String(store.driver.db.prepare("SELECT body FROM data").pluck().get())) as {
      id: string;
    }[];
  expect(read(left)).toEqual(read(right));
  const ids = read(left).map(row => row.id);
  expect(new Set(ids).size).toBe(ids.length);
  expect([...ids].sort()).toEqual(["a", "b", "c", "left", "right"].sort());
});

it("媒体来源元数据整体往返，仅托管原件形成资源持有，未准备的本机来源拒绝发布", () => {
  const codec = standardReplicaCodecs["resource-source@1"];
  const context = { actor: "media", event: "media#1", clock: "1", sequence: "1" };
  for (const meta of [
    { type: "local", filePath: `tau-resource:${"a".repeat(64)}`, title: "原视频" },
    { type: "recording", resourcePath: `tau-resource:${"b".repeat(64)}` },
    { type: "remote", url: "https://example.test/movie" },
    { type: "plugin", ref: { id: "original" } },
    { type: "local", filePath: "" },
  ]) {
    const sql = [sqlValue(JSON.stringify(meta))];
    const field = codec.fromSql(sql, undefined, context);
    expect(codec.toSql(field)).toEqual(sql);
    expect(codec.references?.(field)?.length).toBe(
      ["local", "recording"].includes(meta.type) &&
        ("filePath" in meta ? !!meta.filePath : "resourcePath" in meta)
        ? 1
        : 0
    );
  }
  for (const meta of [
    { type: "local", filePath: "/tmp/original.mp4" },
    { type: "recording", resourcePath: "~/.editor/recording.wav" },
    { type: "local" },
  ])
    expect(() => codec.fromSql([sqlValue(JSON.stringify(meta))], undefined, context)).toThrow();
});

it("资源外观在空值、颜色、HTTP与托管资源间往返，未准备路径和本机CSS地址被拒绝", () => {
  const codec = standardReplicaCodecs["resource-appearance@1"];
  const context = { actor: "appearance", event: "appearance#1", clock: "1", sequence: "1" };
  for (const input of [
    null,
    "",
    "#fff",
    "linear-gradient(120deg, #fff, #000)",
    "https://example.test/cover.png",
    `tau-resource:${"a".repeat(64)}`,
  ]) {
    const values = [sqlValue(input)];
    expect(codec.toSql(codec.fromSql(values, undefined, context))).toEqual(values);
  }
  for (const value of [
    "/private/cover.png",
    "file:///private/cover.png",
    "url(file:///private/cover.png)",
    "javascript:alert(1)",
  ])
    expect(() => codec.fromSql([sqlValue(value)], undefined, context)).toThrow();
});

it.each([false, true])(
  "独立洞见处理合并，旧结果的迟到处理不覆盖新分析快照或误标已读（knowledge=%s）",
  knowledge => {
    const codec = standardReplicaCodecs[knowledge ? "knowledge-insights@1" : "content-insights@1"];
    if (!codec) throw new Error("洞见类型未装配");
    const context = (actor: string, clock: string) => ({
      actor,
      event: `${actor}-${clock}`,
      clock,
      sequence: clock,
    });
    const result = (lead: string) => ({
      lead,
      marks: [
        { id: `${lead}-a`, kind: "gap", text: "问题甲", status: "open" },
        { id: `${lead}-b`, kind: "gap", text: "问题乙", status: "open" },
      ],
      asks: [],
      candidates: 2,
      ...(knowledge ? { growth: [], dismissed: [] } : {}),
    });
    const values = (value: unknown, model = "old-model", time = 10) => [
      sqlValue(canonicalJson(value)),
      ...(knowledge
        ? [
            sqlValue('{"overview":"概述","shift":""}'),
            sqlValue("[]"),
            sqlValue("主题"),
            sqlValue(0),
            sqlValue(model),
            sqlValue(time),
            sqlValue("topic"),
          ]
        : [sqlValue(1), sqlValue(model + "-digest"), sqlValue(model), sqlValue(time)]),
    ];
    const original = result("old"),
      seed = codec.fromSql(values(original), undefined, context("seed", "1"));
    const a = structuredClone(original);
    a.marks[0]!.status = "linked";
    const b = structuredClone(original);
    b.marks[1]!.status = "dismissed";
    const left = codec.fromSql(values(a), seed, context("left", "2")),
      right = codec.fromSql(values(b), seed, context("right", "9"));
    const merged = codec.merge(left, right),
      reverse = codec.merge(right, left);
    expect(codec.toSql(merged)).toEqual(codec.toSql(reverse));
    const state = JSON.parse(String(nativeValue(codec.toSql(merged)[0]!)));
    expect(state.marks.map((mark: { status: string }) => mark.status)).toEqual([
      "linked",
      "dismissed",
    ]);
    const fresh = codec.fromSql(values(result("new"), "new-model", 20), left, context("left", "3"));
    const seen = codec.fromSql(values({ ...b, seenAt: 90 }), right, context("right", "10"));
    const final = codec.toSql(codec.merge(fresh, seen));
    const current = JSON.parse(String(nativeValue(final[0]!)));
    expect(current.lead).toBe("new");
    expect(current.seenAt).toBeUndefined();
    expect(nativeValue(final[knowledge ? 5 : 3]!)).toBe("new-model");
    expect(codec.toSql(seed)).toEqual(codec.normalizeSql?.(values(original)));
  }
);

it.each(["native", "wasm"] as const)(
  "工作区偏好独立增删功能、原文本与合法并发容量跨端保全，失败可直接重试（%s）",
  async backend => {
    const wasm = await WasmReplicaRuntime.create();
    const make = async (actor: string, checkpoint?: ReplicaCheckpoint) => {
      const driver =
        actor === "right" && backend === "wasm"
          ? wasm.open()
          : new ReplicaDriver({ nativeBinding: binding });
      driver.db.exec(MAIN_SQL);
      if (!checkpoint)
        driver.db.exec(`INSERT INTO workspace_preferences VALUES
        ('features.disabled','["base"]',1),('features.onboarding','pending',1),
        ('future.ordered',' ["z", "a", "z"] ',1)`);
      const catalog = readReplicationCatalog(driver.db),
        audit = auditMainReplicationCatalog(catalog);
      const policies = Object.fromEntries(
        catalog.map(table => [
          table.name,
          table.name === "workspace_preferences"
            ? audit.policies[table.name]
            : { scope: "local" as const },
        ])
      );
      const store = await ReplicaStore.open(
        driver,
        { ...namespace, actor },
        policies,
        checkpoint,
        undefined,
        standardReplicaCodecs,
        mainReplicaStoreOptions(policies, {})
      );
      stores.push(store);
      store.reconcile();
      return { store, db: managedReplicaDatabase(store) };
    };
    const left = await make("left"),
      right = await make("right", left.store.checkpoint());
    WorkspacePreferencesTable.save(left.db, { disabledFeatures: ["left"], onboarding: "done" });
    WorkspacePreferencesTable.save(right.db, { disabledFeatures: ["base", "right"] });
    await exchange(left.store, right.store);
    await exchange(right.store, left.store);
    for (const peer of [left, right]) {
      expect(WorkspacePreferencesTable.get(peer.db)).toEqual({
        disabledFeatures: ["left", "right"],
        onboarding: "done",
      });
      expect(
        peer.db
          .prepare("SELECT value FROM workspace_preferences WHERE key='future.ordered'")
          .pluck()
          .get()
      ).toBe(' ["z", "a", "z"] ');
    }
    const before = canonicalJson(left.store.logicalRows()),
      frames = left.store.frames();
    left.store.driver.db.exec(
      "CREATE TRIGGER fail_preferences BEFORE UPDATE ON workspace_preferences WHEN NEW.key='features.onboarding' BEGIN SELECT RAISE(ABORT,'injected preference failure'); END"
    );
    expect(() =>
      WorkspacePreferencesTable.save(left.db, {
        disabledFeatures: ["rollback"],
        onboarding: "pending",
      })
    ).toThrow("injected preference failure");
    expect(canonicalJson(left.store.logicalRows())).toBe(before);
    expect(left.store.frames()).toEqual(frames);
    left.store.driver.db.exec("DROP TRIGGER fail_preferences");
    WorkspacePreferencesTable.save(left.db, { disabledFeatures: [], onboarding: "pending" });
    await exchange(left.store, right.store);
    await exchange(right.store, left.store);
    const a = Array.from({ length: 200 }, (_, n) => `left-${n}`),
      b = Array.from({ length: 200 }, (_, n) => `right-${n}`);
    WorkspacePreferencesTable.save(left.db, { disabledFeatures: a });
    WorkspacePreferencesTable.save(right.db, { disabledFeatures: b });
    await exchange(left.store, right.store);
    await exchange(right.store, left.store);
    expect(new Set(WorkspacePreferencesTable.get(left.db).disabledFeatures)).toEqual(
      new Set([...a, ...b])
    );
    const merged = WorkspacePreferencesTable.get(left.db).disabledFeatures;
    WorkspacePreferencesTable.save(left.db, {
      disabledFeatures: merged.filter(id => id !== "left-0"),
    });
    await exchange(left.store, right.store);
    await exchange(right.store, left.store);
    expect(new Set(WorkspacePreferencesTable.get(right.db).disabledFeatures)).toEqual(
      new Set([...a.slice(1), ...b])
    );
    const unchanged = left.store.frames();
    left.store.write(db => db.exec("UPDATE workspace_preferences SET value=value"));
    expect(left.store.frames()).toEqual(unchanged);
    for (const frame of right.store.frames()) await left.store.receive(frame);
    expect(WorkspacePreferencesTable.get(left.db)).toEqual(WorkspacePreferencesTable.get(right.db));
  }
);

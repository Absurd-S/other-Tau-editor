/**
 * pi 会话目录表：按场景过滤、置顶排序、分支子树级联删除、部分更新。
 */
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import ChatSessionTable from "../tables/chat-session";
import EntityLineageTable from "../tables/entity-lineage";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, resolve, sep } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { adoptPiSessionCatalog, assertPiSessionCatalogWritable } from "../pi-session-adoption";

let nativeAvailable = true;
try {
  const probe = new Database(":memory:");
  probe.close();
} catch {
  nativeAvailable = false;
}

describe.skipIf(!nativeAvailable)("ChatSessionTable", () => {
  let db: Database.Database;
  const directories: string[] = [];
  const native = (id: string, directory?: string, parentSession?: string) => {
    if (!directory) {
      directory = mkdtempSync(resolve(tmpdir(), "tau-session-adoption-"));
      directories.push(directory);
    }
    const manager = SessionManager.create(directory, directory, { id, parentSession });
    manager.appendMessage({ role: "user", content: "native question", timestamp: 1 });
    const sessionFile = manager.getSessionFile();
    if (!sessionFile) throw new Error("Native test session is missing its file");
    return { sessionId: manager.getSessionId(), sessionFile, sessionManager: manager };
  };

  beforeEach(() => {
    db = new Database(":memory:");
    db.exec(`
      CREATE TABLE video_notes(id INTEGER PRIMARY KEY);
      INSERT INTO video_notes VALUES(42);
      CREATE TABLE pdfs(id INTEGER PRIMARY KEY);
      INSERT INTO pdfs VALUES(7),(8);
      CREATE TABLE chat_session_records(id TEXT PRIMARY KEY,session_id TEXT,material TEXT);
      CREATE TABLE chat_session (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        domain_ref TEXT,
        session_file TEXT NOT NULL,
        cwd TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL DEFAULT '',
        title_dirty INTEGER NOT NULL DEFAULT 0,
        group_id INTEGER,
        order_num INTEGER,
        archived INTEGER NOT NULL DEFAULT 0,
        source TEXT NOT NULL DEFAULT 'desktop',
        message_count INTEGER NOT NULL DEFAULT 0,
        create_time INTEGER NOT NULL,
        update_time INTEGER NOT NULL
      )
    `);
  });

  afterEach(() => {
    db.close();
    for (const directory of directories.splice(0)) {
      if (!resolve(directory).startsWith(resolve(tmpdir()) + sep))
        throw new Error("Test cleanup escaped temporary directory");
      rmSync(directory, { recursive: true, force: true });
    }
  });

  const create = (id: string, extra: Record<string, unknown> = {}) =>
    ChatSessionTable.create(db, {
      id,
      scope: "main-chat",
      sessionFile: `${id}.jsonl`,
      title: id,
      ...extra,
    });

  it("批量删除跨媒体拥有者仅清理选中会话，拥有者失败时目录原处回滚", async () => {
    db.exec(
      "CREATE TABLE audio_note_sources(id INTEGER PRIMARY KEY);INSERT INTO audio_note_sources VALUES(42)"
    );
    create("video", { scope: "video-note-chat", domainRef: "42" });
    create("audio", { scope: "audio-note-chat", domainRef: "42" });
    create("pdf", { scope: "pdf-chat", domainRef: "7" });
    const original = db.prepare("SELECT * FROM chat_session ORDER BY id").all();
    const domains = [
      { scope: "video-note-chat" as const, domainRef: "42" },
      { scope: "audio-note-chat" as const, domainRef: "42" },
    ];
    await expect(
      ChatSessionTable.removeDomainsWithOwner(db, domains, () => {
        db.exec("DELETE FROM video_notes WHERE id=42");
        throw new Error("owner-delete-failed");
      })
    ).rejects.toThrow("owner-delete-failed");
    expect(db.prepare("SELECT * FROM chat_session ORDER BY id").all()).toEqual(original);
    expect(db.prepare("SELECT id FROM video_notes").pluck().all()).toEqual([42]);
    await ChatSessionTable.removeDomainsWithOwner(db, domains, () => {
      db.exec("DELETE FROM video_notes WHERE id=42;DELETE FROM audio_note_sources WHERE id=42");
    });
    expect(db.prepare("SELECT id FROM chat_session ORDER BY id").pluck().all()).toEqual(["pdf"]);
    expect(db.prepare("SELECT id FROM video_notes").all()).toEqual([]);
    expect(db.prepare("SELECT id FROM audio_note_sources").all()).toEqual([]);
  });

  it("采用已有原生文件时保留目标目录的用户元数据，并按真实投影更新消息数", () => {
    const session = native("existing-native");
    const original = {
      ...create(session.sessionId, {
        sessionFile:
          process.platform === "win32"
            ? basename(session.sessionFile).toUpperCase()
            : basename(session.sessionFile),
        scope: "main-chat",
        title: "用户保留的标题",
        titleDirty: true,
        groupId: 7,
        orderNum: 3,
        archived: true,
        source: "mobile",
      }),
      scope: "pdf-chat",
      domainRef: "pdf-target",
    };
    // 旧目录的拥有者缺失也不能在采用时改挂到别的对象。
    db.prepare("UPDATE chat_session SET scope=?,domain_ref=? WHERE id=?").run(
      original.scope,
      original.domainRef,
      original.id
    );
    session.sessionManager.appendSessionInfo("native file title");
    const result = adoptPiSessionCatalog(db, "target.db", session, "pdf-chat:pdf-target");
    expect(result.row).toMatchObject({
      id: original.id,
      sessionFile: original.sessionFile,
      title: original.title,
      titleDirty: original.titleDirty,
      scope: original.scope,
      domainRef: original.domainRef,
      source: original.source,
      groupId: original.groupId,
      orderNum: original.orderNum,
      archived: original.archived,
      cwd: session.sessionManager.getCwd(),
      messageCount: 1,
    });
    expect(result.conversationKey).toBe(`target\u0000pdf-chat:${original.id}`);
    expect(adoptPiSessionCatalog(db, "target", session).changed).toBe(false);
  });

  it("原生分叉只继承同库父文件的所属对象，跨库同名文件不能误认父会话", () => {
    const parent = native("parent-native");
    const original = create(parent.sessionId, {
      sessionFile: basename(parent.sessionFile),
      scope: "video-note-chat",
      domainRef: "42",
    });
    const child = native("child-native", parent.sessionManager.getCwd(), parent.sessionFile);
    expect(adoptPiSessionCatalog(db, "target", child).row).toMatchObject({
      scope: original.scope,
      domainRef: original.domainRef,
    });
    const foreign = native("foreign-native", undefined, parent.sessionFile);
    expect(adoptPiSessionCatalog(db, "target", foreign).row).toMatchObject({
      scope: "main-chat",
      domainRef: null,
    });
    expect(ChatSessionTable.getById(db, original.id)).toEqual(original);
  });

  it("同身份指向不同原生文件时回滚采用，原目录不能被静默覆盖", () => {
    const session = native("duplicate-native");
    const original = create(session.sessionId, {
      sessionFile: "original-file.jsonl",
      title: "保留",
    });
    expect(() => adoptPiSessionCatalog(db, "target", session)).toThrow("不同会话文件");
    expect(ChatSessionTable.getById(db, original.id)).toEqual(original);
  });

  it("已归档对话被删除后，迟到的SDK采用不能改成主对话，原文件保持", () => {
    const session = native("deleted-pdf");
    create(session.sessionId, {
      scope: "pdf-chat",
      domainRef: "7",
      sessionFile: basename(session.sessionFile),
    });
    db.prepare("INSERT INTO chat_session_records VALUES('original',?,'{}')").run(session.sessionId);
    db.prepare("DELETE FROM chat_session WHERE id=?").run(session.sessionId);
    const bytes = readFileSync(session.sessionFile);
    expect(() => adoptPiSessionCatalog(db, "target", session)).toThrow("已删除");
    expect(ChatSessionTable.getById(db, session.sessionId)).toBeNull();
    expect(readFileSync(session.sessionFile)).toEqual(bytes);
    const child = native(
      "deleted-parent-fork",
      session.sessionManager.getCwd(),
      session.sessionFile
    );
    expect(() => adoptPiSessionCatalog(db, "target", child)).toThrow("父会话目录已删除");
    expect(ChatSessionTable.getById(db, child.sessionId)).toBeNull();
  });

  it("普通聊天目录被其他设备删除后拒绝活动SDK继续追加，原文件保持", () => {
    const session = native("main-admission");
    create(session.sessionId, { sessionFile: basename(session.sessionFile) });
    expect(() => assertPiSessionCatalogWritable(db, session, "main-chat")).not.toThrow();
    const bytes = readFileSync(session.sessionFile);
    db.prepare("DELETE FROM chat_session WHERE id=?").run(session.sessionId);
    expect(() => assertPiSessionCatalogWritable(db, session, "main-chat")).toThrow(
      "目录已删除或改绑"
    );
    expect(readFileSync(session.sessionFile)).toEqual(bytes);
  });

  it("拥有者或目录删除后拒绝PDF新输入，旧目录接管仍保留元数据", () => {
    const session = native("pdf-admission");
    create(session.sessionId, {
      scope: "pdf-chat",
      domainRef: "7",
      sessionFile: basename(session.sessionFile),
      title: "保留标题",
    });
    expect(() => assertPiSessionCatalogWritable(db, session, "pdf-chat:7")).not.toThrow();
    db.prepare("DELETE FROM pdfs WHERE id=7").run();
    expect(() => assertPiSessionCatalogWritable(db, session, "pdf-chat:7")).toThrow(
      "拥有者已删除或不存在"
    );
    expect(adoptPiSessionCatalog(db, "target", session).row.title).toBe("保留标题");
    db.prepare("DELETE FROM chat_session WHERE id=?").run(session.sessionId);
    expect(() => assertPiSessionCatalogWritable(db, session, "pdf-chat:7")).toThrow("目录已删除");
    expect(() => adoptPiSessionCatalog(db, "target", session, "pdf-chat:7")).toThrow("目录已删除");
    expect(ChatSessionTable.getById(db, session.sessionId)).toBeNull();
  });

  it("手机创建的会话保留来源，不伪装为桌面会话", () => {
    create("mobile-session", { source: "mobile" });
    expect(ChatSessionTable.getById(db, "mobile-session")?.source).toBe("mobile");
    expect(ChatSessionTable.list(db, { scope: "main-chat" })[0].source).toBe("mobile");
  });

  it("按场景与所属对象过滤，主聊天与 PDF 对话互不串", () => {
    create("main-1");
    create("pdf-a-1", { scope: "pdf-chat", domainRef: "7" });
    create("pdf-b-1", { scope: "pdf-chat", domainRef: "8" });

    expect(ChatSessionTable.list(db, { scope: "main-chat" }).map(row => row.id)).toEqual([
      "main-1",
    ]);
    expect(
      ChatSessionTable.list(db, { scope: "pdf-chat", domainRef: "7" }).map(row => row.id)
    ).toEqual(["pdf-a-1"]);
    expect(
      ChatSessionTable.list(db, { scope: "main-chat", domainRef: null }).map(row => row.id)
    ).toEqual(["main-1"]);
  });

  it("置顶在前（按置顶顺序），其余按最近更新降序；归档默认不出现", () => {
    create("old", { updateTime: 1, createTime: 1 });
    create("new", { updateTime: 3, createTime: 3 });
    create("pinned", { updateTime: 2, createTime: 2 });
    create("archived", { archived: true, updateTime: 9, createTime: 9 });
    ChatSessionTable.pin(db, "pinned");

    expect(ChatSessionTable.list(db, { scope: "main-chat" }).map(row => row.id)).toEqual([
      "pinned",
      "new",
      "old",
    ]);
    expect(
      ChatSessionTable.list(db, { scope: "main-chat", includeArchived: true }).map(row => row.id)
    ).toContain("archived");
  });

  it("置顶序号在同场景同对象内递增，取消置顶清空", () => {
    create("a");
    create("b");
    create("pdf", { scope: "pdf-chat", domainRef: "7" });
    expect(ChatSessionTable.pin(db, "a")?.orderNum).toBe(1);
    expect(ChatSessionTable.pin(db, "b")?.orderNum).toBe(2);
    // 另一个场景的置顶序号独立
    expect(ChatSessionTable.pin(db, "pdf")?.orderNum).toBe(1);
    expect(ChatSessionTable.unpin(db, "a")?.orderNum).toBeNull();
  });

  it("部分更新只写传入字段", () => {
    create("s", { groupId: 3, title: "原标题" });
    const updated = ChatSessionTable.update(db, "s", { title: "新标题", titleDirty: true });
    expect(updated).toMatchObject({ title: "新标题", titleDirty: true, groupId: 3 });
  });

  it("删除只删这一行（分支都在会话文件内部），其它对话不受影响", async () => {
    create("a");
    create("b");
    await ChatSessionTable.remove(db, "a");
    expect(ChatSessionTable.getById(db, "a")).toBeNull();
    expect(ChatSessionTable.getById(db, "b")).not.toBeNull();
  });

  const legacy = (
    id: string,
    extra: { scope: string; domainRef?: string | null; sessionFile?: string }
  ) => {
    db.prepare(
      "INSERT INTO chat_session(id,scope,domain_ref,session_file,create_time,update_time)VALUES(?,?,?,?,1,1)"
    ).run(id, extra.scope, extra.domainRef ?? null, extra.sessionFile ?? `${id}.jsonl`);
  };

  it("幂等归并旧阅读页分桶至 main-chat，保留 sessionFile 并写入 discussed_in 血缘", async () => {
    db.exec(`
      CREATE TABLE entity_lineage (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        src_kind TEXT NOT NULL,
        src_id TEXT NOT NULL,
        src_anchor TEXT,
        dst_kind TEXT NOT NULL,
        dst_id TEXT NOT NULL,
        relation TEXT NOT NULL,
        create_time INTEGER NOT NULL,
        UNIQUE(src_kind, src_id, dst_kind, dst_id, relation)
      )
    `);
    const original = native("pdf-s1");
    const originalBytes = readFileSync(original.sessionFile);
    legacy("pdf-s1", {
      scope: "pdf-chat",
      domainRef: "42",
      sessionFile: basename(original.sessionFile),
    });
    legacy("vid-s1", { scope: "video-note-chat", domainRef: "7", sessionFile: "101_vid-s1.jsonl" });
    legacy("aud-s1", { scope: "audio-note-chat", domainRef: "9", sessionFile: "102_aud-s1.jsonl" });
    legacy("nb-s1", {
      scope: "vibe-learning-chat",
      domainRef: "3",
      sessionFile: "103_nb-s1.jsonl",
    });
    legacy("main-s1", { scope: "main-chat", sessionFile: "104_main-s1.jsonl" });

    // 第一次归并迁移 3 条阅读页历史会话
    expect(await ChatSessionTable.mergeLegacyReadingScopes(db)).toBe(3);

    expect(ChatSessionTable.getById(db, "pdf-s1")).toMatchObject({
      scope: "main-chat",
      domainRef: null,
      sessionFile: basename(original.sessionFile),
    });
    expect(ChatSessionTable.getById(db, "vid-s1")).toMatchObject({
      scope: "main-chat",
      domainRef: null,
      sessionFile: "101_vid-s1.jsonl",
    });
    expect(ChatSessionTable.getById(db, "aud-s1")).toMatchObject({
      scope: "main-chat",
      domainRef: null,
      sessionFile: "102_aud-s1.jsonl",
    });
    // Notebook 与原 main-chat 均不受影响
    expect(ChatSessionTable.getById(db, "nb-s1")).toMatchObject({
      scope: "vibe-learning-chat",
      domainRef: "3",
    });
    expect(ChatSessionTable.getById(db, "main-s1")).toMatchObject({
      scope: "main-chat",
      domainRef: null,
    });

    // 血缘可反查各文档对应的历史对话
    expect(
      EntityLineageTable.findDst(db, { kind: "pdf", id: 42 }, "discussed_in", "chat-session")
    ).toEqual([{ kind: "chat-session", id: "pdf-s1" }]);
    expect(
      EntityLineageTable.findDst(db, { kind: "video-note", id: 7 }, "discussed_in", "chat-session")
    ).toEqual([{ kind: "chat-session", id: "vid-s1" }]);
    expect(
      EntityLineageTable.findDst(db, { kind: "audio-note", id: 9 }, "discussed_in", "chat-session")
    ).toEqual([{ kind: "chat-session", id: "aud-s1" }]);

    // 重复执行幂等无副作用
    expect(await ChatSessionTable.mergeLegacyReadingScopes(db)).toBe(0);
    expect(readFileSync(original.sessionFile)).toEqual(originalBytes);
    expect(
      EntityLineageTable.findSrc(db, { kind: "chat-session", id: "pdf-s1" }, "discussed_in")
    ).toEqual([{ kind: "pdf", id: 42 }]);
  });

  const createLineage = () =>
    db.exec(
      `CREATE TABLE entity_lineage(id INTEGER PRIMARY KEY,src_kind TEXT NOT NULL,src_id TEXT NOT NULL,src_anchor TEXT,dst_kind TEXT NOT NULL,dst_id TEXT NOT NULL,relation TEXT NOT NULL,create_time INTEGER NOT NULL,UNIQUE(src_kind,src_id,dst_kind,dst_id,relation))`
    );

  it.each([null, "", "pdf-target", "0x2", "1e3", "9007199254740993", "-1", "1.5"])(
    "归属 %s 非法时拒绝整批迁移并保全原始数据",
    async domainRef => {
      createLineage();
      legacy("valid", { scope: "pdf-chat", domainRef: "42" });
      legacy("invalid", { scope: "audio-note-chat", domainRef });
      const before = db.prepare("SELECT * FROM chat_session ORDER BY id").all();
      await expect(ChatSessionTable.mergeLegacyReadingScopes(db)).rejects.toThrow("归属无效");
      expect(db.prepare("SELECT * FROM chat_session ORDER BY id").all()).toEqual(before);
      expect(db.prepare("SELECT count(*) AS count FROM entity_lineage").get()).toEqual({
        count: 0,
      });
    }
  );
  it("迁移中途写入失败时回滚先前行与血缘，不触碰会话文件", async () => {
    createLineage();
    const session = native("rollback-reading");
    const bytes = readFileSync(session.sessionFile);
    legacy("rollback-reading", {
      scope: "pdf-chat",
      domainRef: "42",
      sessionFile: basename(session.sessionFile),
    });
    legacy("second", { scope: "video-note-chat", domainRef: "43" });
    db.exec(
      `CREATE TRIGGER fail_second BEFORE INSERT ON entity_lineage WHEN NEW.dst_id='second' BEGIN SELECT RAISE(ABORT,'lineage unavailable'); END`
    );
    const before = db.prepare("SELECT * FROM chat_session ORDER BY id").all();
    await expect(ChatSessionTable.mergeLegacyReadingScopes(db)).rejects.toThrow(
      "lineage unavailable"
    );
    expect(db.prepare("SELECT * FROM chat_session ORDER BY id").all()).toEqual(before);
    expect(db.prepare("SELECT count(*) AS count FROM entity_lineage").get()).toEqual({ count: 0 });
    expect(readFileSync(session.sessionFile)).toEqual(bytes);
  });
  it("缺少或损坏血缘表时明确失败并保留旧作用域供修复重试", async () => {
    legacy("legacy", { scope: "video-note-chat", domainRef: "7" });
    await expect(ChatSessionTable.mergeLegacyReadingScopes(db)).rejects.toThrow("no such table");
    expect(ChatSessionTable.getById(db, "legacy")).toMatchObject({
      scope: "video-note-chat",
      domainRef: "7",
    });
    db.exec("CREATE TABLE entity_lineage(id INTEGER PRIMARY KEY)");
    await expect(ChatSessionTable.mergeLegacyReadingScopes(db)).rejects.toThrow();
    expect(ChatSessionTable.getById(db, "legacy")).toMatchObject({
      scope: "video-note-chat",
      domainRef: "7",
    });
    db.exec("DROP TABLE entity_lineage");
    createLineage();
    expect(await ChatSessionTable.mergeLegacyReadingScopes(db)).toBe(1);
  });
});

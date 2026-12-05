import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import schema from "@tau/db-schema/schema/main.sql?raw";

const paths = vi.hoisted(() => ({ root: "", sessions: "" }));
vi.mock("../../utils/PathUtil", () => ({ default: { getAppDir: () => paths.root } }));
vi.mock("../pi-session-paths", async importOriginal => ({
  ...(await importOriginal<typeof import("../pi-session-paths")>()),
  chatSessionDirOfDb: () => paths.sessions || undefined,
}));
vi.mock("../tables/operation", () => ({ default: { insertOperation: vi.fn() } }));
const index = vi.hoisted(() => ({ remove: vi.fn() }));
vi.mock("../pdf-index-db", () => ({ default: { deleteDatabase: index.remove } }));
vi.mock("../pi-session-host", async () => {
  const { PiSessionAccess } = await import("../pi-session-access");
  const access = new PiSessionAccess();
  return { default: { prepareFileRemoval: async (files: string[]) => access.acquire(files) } };
});

import PdfTable from "../tables/pdf";
import ChatSessionTable, { onChatSessionsDeleted } from "../tables/chat-session";
import { executeDatabaseCommand } from "../database-command";

let db: Database.Database;
beforeEach(() => {
  paths.root = mkdtempSync(join(tmpdir(), "pdf-delete-"));
  paths.sessions = join(paths.root, "sessions", "notes");
  mkdirSync(paths.sessions, { recursive: true });
  db = new Database(join(paths.root, "notes.db"));
  db.exec(schema);
  db.pragma("foreign_keys=ON");
  db.prepare(
    "INSERT INTO pdfs(id,create_time,update_time,is_local)VALUES(42,1,2,1),(43,1,2,1)"
  ).run();
  index.remove.mockClear();
});
afterEach(() => {
  db.close();
  rmSync(paths.root, { recursive: true, force: true });
  paths.sessions = "";
});

const session = (id: string, owner = 42) => {
  const file = join(paths.sessions, `${id}.jsonl`);
  writeFileSync(file, `owned ${id}\n`);
  db.prepare(
    "INSERT INTO chat_session(id,scope,domain_ref,session_file,create_time,update_time)VALUES(?,'pdf-chat',?,?,1,2)"
  ).run(id, String(owner), `${id}.jsonl`);
  return file;
};
const remove = (id = 42) =>
  executeDatabaseCommand(db, PdfTable.getListenEvents()["delete-pdf"], db, id);
const related = () =>
  ["pdfs", "pdf_annotations", "pdf_bookmarks", "chat_session", "entity_lineage"].map(table =>
    db.prepare(`SELECT * FROM ${table} ORDER BY id`).all()
  );
const annotation = () => {
  db.exec(
    "INSERT INTO pdf_annotations(id,pdf_id,create_time,update_time,page_num,annotation_payload,notes)VALUES(1,42,1,2,0,'{}','[]');INSERT INTO pdf_bookmarks(id,pdf_id,create_time,update_time,bookmark_payload)VALUES(1,42,1,2,'{}')"
  );
};

describe("PdfTable.removePdf", () => {
  it("同一事务删除拥有者、批注与书签，提交后清理本机索引", async () => {
    annotation();
    ChatSessionTable.create(db, {
      id: "shared-main",
      scope: "main-chat",
      sessionFile: "main.jsonl",
    });
    db.exec(
      "INSERT INTO entity_lineage(src_kind,src_id,dst_kind,dst_id,relation,create_time)VALUES('pdf','42','chat-session','shared-main','discussed_in',1),('pdf','43','chat-session','shared-main','discussed_in',1)"
    );
    expect(await remove()).toBe(1);
    expect(db.prepare("SELECT src_id,dst_id FROM entity_lineage").all()).toEqual([
      { src_id: "43", dst_id: "shared-main" },
    ]);
    expect(ChatSessionTable.getById(db, "shared-main")?.scope).toBe("main-chat");
    expect(db.prepare("SELECT id FROM pdfs ORDER BY id").pluck().all()).toEqual([43]);
    expect(db.prepare("SELECT id FROM pdf_annotations").all()).toEqual([]);
    expect(db.prepare("SELECT id FROM pdf_bookmarks").all()).toEqual([]);
    expect(index.remove).toHaveBeenCalledWith("notes.db", 42);
  });

  it("只在提交后删除本PDF的对话与文件，其他PDF对话和原件保留", async () => {
    const file = session("selected"),
      other = session("other", 43);
    const original = join(paths.root, "original.pdf");
    writeFileSync(original, "original bytes");
    db.prepare("UPDATE pdfs SET file_path=? WHERE id=42").run(original);
    const committed: boolean[] = [];
    const stop = onChatSessionsDeleted(() => committed.push(!db.inTransaction));
    try {
      expect(await remove()).toBe(1);
      expect(db.prepare("SELECT id FROM chat_session").pluck().all()).toEqual(["other"]);
      expect(existsSync(file)).toBe(false);
      expect(readFileSync(other, "utf8")).toBe("owned other\n");
      expect(readFileSync(original, "utf8")).toBe("original bytes");
      expect(committed).toEqual([true]);
      expect(await remove()).toBe(0);
    } finally {
      stop();
    }
  });

  it.each(["statement", "commit"])(
    "删除的%s失败时，原行、对话文件、索引与删除通知保持",
    async failure => {
      annotation();
      db.exec(
        "INSERT INTO entity_lineage(src_kind,src_id,dst_kind,dst_id,relation,create_time)VALUES('pdf','42','chat-session','kept','discussed_in',1)"
      );
      const file = session("kept"),
        before = related(),
        bytes = readFileSync(file);
      if (failure === "statement")
        db.exec(
          "CREATE TEMP TRIGGER fail_pdf_delete BEFORE DELETE ON pdfs BEGIN SELECT RAISE(ABORT,'delete failed');END"
        );
      else
        db.exec(
          "CREATE TEMP TABLE delete_parent(id PRIMARY KEY);CREATE TEMP TABLE delete_child(parent REFERENCES delete_parent(id) DEFERRABLE INITIALLY DEFERRED);CREATE TEMP TRIGGER fail_pdf_delete AFTER DELETE ON pdfs BEGIN INSERT INTO delete_child VALUES(999);END"
        );
      const notice = vi.fn(),
        stop = onChatSessionsDeleted(notice);
      try {
        await expect(remove()).rejects.toThrow(
          failure === "statement" ? "delete failed" : "FOREIGN KEY"
        );
        expect(related()).toEqual(before);
        expect(readFileSync(file)).toEqual(bytes);
        expect(index.remove).not.toHaveBeenCalled();
        expect(notice).not.toHaveBeenCalled();
        db.exec("DROP TRIGGER fail_pdf_delete");
        expect(await remove()).toBe(1);
        expect(existsSync(file)).toBe(false);
      } finally {
        stop();
      }
    }
  );

  it("直接删除一条PDF对话不删除同PDF的其他对话或拥有者", async () => {
    const file = session("selected"),
      other = session("other");
    await executeDatabaseCommand(
      db,
      ChatSessionTable.getListenEvents()["chat-session:delete"],
      db,
      "selected"
    );
    expect(existsSync(file)).toBe(false);
    expect(existsSync(other)).toBe(true);
    expect(db.prepare("SELECT id FROM pdfs WHERE id=42").get()).toEqual({ id: 42 });
    expect(db.prepare("SELECT id FROM chat_session").pluck().all()).toEqual(["other"]);
  });

  it.each(["pdf", "chat"])(
    "准备期间%s被用户修改时，删除回队且新资料和文件不被覆盖",
    async target => {
      const file = session("changed"),
        bytes = readFileSync(file);
      const deleting = remove();
      if (target === "pdf")
        db.prepare("UPDATE pdfs SET file_name='用户的新标题' WHERE id=42").run();
      else ChatSessionTable.update(db, "changed", { title: "用户的新对话标题" });
      const expected = related();
      await expect(deleting).rejects.toThrow("已变化");
      expect(related()).toEqual(expected);
      expect(readFileSync(file)).toEqual(bytes);
      expect(index.remove).not.toHaveBeenCalled();
    }
  );

  it("删除后的旧页面不能再新建或转入该PDF的对话", async () => {
    await remove();
    expect(() =>
      ChatSessionTable.create(db, {
        id: "late",
        scope: "pdf-chat",
        domainRef: "42",
        sessionFile: "late.jsonl",
      })
    ).toThrow("对话拥有者已删除或不存在");
    ChatSessionTable.create(db, { id: "kept-main", scope: "main-chat", sessionFile: "main.jsonl" });
    expect(() =>
      ChatSessionTable.update(db, "kept-main", { scope: "pdf-chat", domainRef: "42" })
    ).toThrow("对话拥有者已删除或不存在");
    expect(ChatSessionTable.getById(db, "late")).toBeNull();
    expect(ChatSessionTable.getById(db, "kept-main")?.scope).toBe("main-chat");
  });
});

describe("PdfTable 缩略图", () => {
  const source = { filePath: "", isLocal: true, remoteUrl: "" };
  const cached = (id = 42) => PdfTable.getPdfLibrary(db).find(pdf => pdf.id === id)?.thumbnailPath;

  it("按库保存当前原件的缩略图，行不存在时不落盘", () => {
    PdfTable.saveThumbnail(db, 41, new Uint8Array([1]), 3, source);
    expect(existsSync(join(paths.root, "pdf-thumbnails"))).toBe(false);
    PdfTable.saveThumbnail(db, 42, new Uint8Array([1]), 3, source);
    const path = cached();
    if (!path) throw new Error("当前原件的缩略图未保存");
    expect(path.startsWith(join(paths.root, "pdf-thumbnails", "notes"))).toBe(true);
    expect(readFileSync(path)).toEqual(Buffer.from([1]));
    expect(PdfTable.getPdfById(db, 42).pageCount).toBe(3);
  });

  it("删除提交后再清理当前原件的缩略图", async () => {
    PdfTable.saveThumbnail(db, 42, new Uint8Array([1]), 3, source);
    const path = cached();
    if (!path) throw new Error("删除前缩略图未保存");
    await remove();
    expect(existsSync(path)).toBe(false);
    PdfTable.saveThumbnail(db, 42, new Uint8Array([2]), 9, source);
    expect(existsSync(path)).toBe(false);
  });

  it("换原件后拒绝迟到页数与封面，改名仍允许当前原件写回", () => {
    for (const [before, after] of [
      [
        { ...source, filePath: "/original.pdf" },
        { ...source, filePath: "/replacement.pdf" },
      ],
      [
        { ...source, isLocal: false, remoteUrl: "https://example.test/a.pdf" },
        { ...source, isLocal: false, remoteUrl: "https://example.test/b.pdf" },
      ],
      [
        { ...source, filePath: `tau-resource:${"a".repeat(64)}` },
        { ...source, filePath: `tau-resource:${"b".repeat(64)}` },
      ],
    ]) {
      db.prepare("UPDATE pdfs SET file_path=?,is_local=?,remote_url=? WHERE id=42").run(
        before.filePath,
        Number(before.isLocal),
        before.remoteUrl
      );
      PdfTable.saveThumbnail(db, 42, new Uint8Array([1]), 3, before);
      const oldPath = cached();
      if (!oldPath) throw new Error("原件缓存未保存");
      db.prepare(
        "UPDATE pdfs SET file_path=?,is_local=?,remote_url=?,file_name='并发改名',page_count=11 WHERE id=42"
      ).run(after.filePath, Number(after.isLocal), after.remoteUrl);
      expect(cached()).toBeNull();
      PdfTable.saveThumbnail(db, 42, new Uint8Array([2]), 999, before);
      expect(PdfTable.getPdfById(db, 42).pageCount).toBe(11);
      expect(readFileSync(oldPath)).toEqual(Buffer.from([1]));
      expect(cached()).toBeNull();
      PdfTable.saveThumbnail(db, 42, new Uint8Array([3]), 7, after);
      const newPath = cached();
      if (!newPath) throw new Error("新原件缓存未保存");
      expect(newPath).not.toBe(oldPath);
      expect(readFileSync(newPath)).toEqual(Buffer.from([3]));
      expect(PdfTable.getPdfById(db, 42).pageCount).toBe(7);
      expect(PdfTable.getPdfById(db, 42).fileName).toBe("并发改名");
    }
  });
});

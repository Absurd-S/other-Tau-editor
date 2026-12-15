// @vitest-environment node
import Database from "better-sqlite3";
import { mkdtemp, mkdir, readFile, rm, writeFile, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, it, expect, vi } from "vitest";
import * as Y from "yjs";
import { WhiteboardModel } from "@tau/collaboration";
import {
  prepareContentContract,
  prepareWhiteboardContract,
} from "@tau/db-schema/content-contracts";
import {
  collectNodeDocumentResources,
  createNodeDocument,
  readNodeDocument,
} from "@tau/collaboration";
import { ContentDocumentStateTable } from "../../../modules/tables/content-document-state";
import { ContentDocumentTable } from "../../../modules/tables/content-document";
import schema from "@tau/db-schema/schema/main.sql?raw";
import { localResourceFixture } from "../../../modules/__tests__/local-resource-fixture";
import { resourceUpgrade } from "../resource-upgrade";
import type { UpgradeSource } from "../resource-upgrade-files";
import type { ResourceUpgradeAction } from "@/commands/contracts/library-storage";

vi.mock("electron");
let root: string, db: Database.Database;
const legacy = "~/.editor/resources/笔记.html";
const page = (action: ResourceUpgradeAction, run = "", source = library()) =>
  resourceUpgrade(source, action, run);
function library(): UpgradeSource {
  const files = localResourceFixture(db, root);
  return {
    db,
    context: { directory: root, locationId: "here", home: root },
    check: () => {
      if (!db.open) throw new Error("closed");
    },
    importFile: (path, check) => files.importFile(path, check),
  };
}
function add(url: string) {
  db.prepare(
    "INSERT INTO web_link(create_time,update_time,title,url,source_type) VALUES(1,1,'网页',?,'local')"
  ).run(url);
}
const url = (id = 1) => db.prepare("SELECT url FROM web_link WHERE id=?").pluck().get(id) as string;
async function finish(action: "start" | "undo" = "start") {
  let status = await page(action, (await page("status")).run);
  for (let i = 0; i < 80 && status.phase === "running"; i++)
    status = await page("next", status.run);
  expect(status.phase).toBe("done");
  return status;
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "resource-upgrade-"));
  db = new Database(join(root, "library.db"));
  db.exec(schema);
  db.prepare(
    "INSERT INTO library_identity(id,source_id,baseline_id,create_time) VALUES(1,'test-source','baseline',1)"
  ).run();
  await mkdir(join(root, "resources"));
  await writeFile(join(root, "resources", "笔记.html"), "<p>原文</p>");
});
afterEach(async () => {
  db.close();
  await rm(root, { recursive: true, force: true });
});

it.each(["pdfs", "ebooks"] as const)(
  "%s 远程地址中的本库原件可整理并离线重组，撤销后保留原始空值和远程来源",
  async table => {
    const name = table === "pdfs" ? "旧书.pdf" : "旧书.epub";
    const original = "~/.editor/resources/" + name;
    const bytes = Buffer.from(table === "pdfs" ? "%PDF-1.7\n旧书" : "PK\x03\x04旧书");
    await writeFile(join(root, "resources", name), bytes);
    const insert = db.prepare(
      `INSERT INTO ${table}(create_time,update_time,is_local,file_name,file_path,remote_url) VALUES(1,1,0,?,?,?)`
    );
    insert.run(name, table === "pdfs" ? null : "", original);
    insert.run(name, "", "https://example.org/resources/" + name);
    const rows = () =>
      db.prepare(`SELECT is_local,file_path,remote_url FROM ${table} ORDER BY id`).all() as {
        file_path: string | null;
      }[];
    const before = rows();
    expect(await finish()).toMatchObject({ changed: 1 });
    const [book, remote] = rows();
    expect(remote).toEqual(before[1]);
    expect(book).toMatchObject({
      is_local: 1,
      file_path: expect.stringMatching(/^tau-resource:/),
      remote_url: "",
    });
    const files = localResourceFixture(db, root);
    if (!book.file_path) throw new Error("旧书没有生成本库引用");
    const path = await files.resolve(book.file_path);
    if (!path) throw new Error("旧书未完成导入");
    await rm(path);
    if (table === "ebooks") {
      const { default: EbookTable } = await import("../../../modules/tables/ebook");
      expect(
        EbookTable.getEbookLibrary(db).find(item => item.filePath === book.file_path)
      ).toMatchObject({
        fileMissing: false,
        filePending: true,
      });
    }
    expect(await files.resolve(book.file_path)).toBe(path);
    expect(await readFile(path)).toEqual(bytes);
    await finish("undo");
    expect(rows()).toEqual(before);
  }
);

it("中断后从提交位置继续，缺件、库外链接和同名替换均不会被猜测修复", async () => {
  add(legacy);
  add("~/.editor/resources/missing.html");
  add("https://example.org/note.html");
  const external = join(root, "外部.html");
  await writeFile(external, "外部");
  add(external);
  await symlink(external, join(root, "resources", "link.html"));
  add("~/.editor/resources/link.html");
  db.prepare(
    "INSERT INTO pdfs(create_time,update_time,is_local,file_path,content_hash) VALUES(1,1,1,?,?)"
  ).run(legacy, "0".repeat(64));
  expect((await page("status")).phase).toBe("idle");
  expect(
    db.prepare("SELECT key FROM migration_meta WHERE key LIKE 'library-resource-upgrade:%'").all()
  ).toEqual([]);
  const { run } = await page("start");
  await page("next", run);
  await page("pause", run);
  db.close();
  db = new Database(join(root, "library.db"));
  const final = await finish();
  expect(final).toMatchObject({ changed: 1, run, issues: { missing: 1, invalid: 1, changed: 1 } });
  const file = await localResourceFixture(db, root).resolve(url());
  if (!file) throw new Error("迁移原件不可读");
  expect(await readFile(file, "utf8")).toBe("<p>原文</p>");
  expect(url(2)).toBe("~/.editor/resources/missing.html");
  expect(url(3)).toBe("https://example.org/note.html");
  expect(url(4)).toBe(external);
  expect(url(5)).toBe("~/.editor/resources/link.html");
  expect(db.prepare("SELECT file_path FROM pdfs").pluck().get()).toBe(legacy);
  expect((await finish()).changed).toBe(0);
  await writeFile(join(root, "resources", "笔记.html"), "同名新文件");
  expect((await finish("undo")).issues.changed).toBe(1);
  expect(await readFile(file, "utf8")).toBe("<p>原文</p>");
});

it("撤销只恢复仍匹配的原行，正文仅转换资源声明字段", async () => {
  add(legacy);
  add(legacy);
  const nodes = [
    { type: "webview", url: legacy, children: [{ text: "" }] },
    { type: "paragraph", children: [{ text: legacy }] },
  ];
  db.prepare("INSERT INTO contents(create_time,update_time,content) VALUES(1,1,?)").run(
    JSON.stringify(nodes)
  );
  const content = () =>
    JSON.parse(String(db.prepare("SELECT content FROM content_snapshots").pluck().get()));
  const status = await finish();
  expect(status.changed).toBe(3);
  expect(content()[0].url).toBe(url());
  expect(content()[1].children[0].text).toBe(legacy);
  expect(db.prepare("SELECT count(*) FROM resource_blobs").pluck().get()).toBe(1);
  db.prepare("UPDATE web_link SET title='后续编辑' WHERE id=2").run();
  const edited = url(2);
  expect(await finish("undo")).toMatchObject({ changed: 2, issues: { changed: 1 } });
  expect(url()).toBe(legacy);
  expect(url(2)).toBe(edited);
  expect(content()).toEqual(nodes);
});

it("分块网页保留节点与契约身份，检查点和正文在整理与撤销后持有同一原件", async () => {
  const legacyContract = await prepareContentContract("tau.webview", {
    type: "webview",
    dataVersion: 1,
    kind: "block",
    isVoid: true,
  });
  const node = {
    type: "webview",
    url: legacy,
    sourceType: "local",
    collabId: "html",
    tauContract: legacyContract.id,
    children: [{ type: "formatted", text: "" }],
  };
  db.prepare(
    "INSERT INTO contents(id,create_time,update_time,content,count,ref_count) VALUES(9,1,1,'[]',0,1)"
  ).run();
  const stored = ContentDocumentTable.commit(
    db,
    9,
    {
      documentId: "html-document",
      contracts: { [legacyContract.id]: legacyContract.contract },
      content: [node],
    },
    { installDocument: true, count: 0 }
  );
  const state = await createNodeDocument(
    { documentId: stored.documentId, baselineId: "baseline", epoch: 0 },
    { title: "", bannerBg: "", bannerPosition: "center", content: [node] },
    stored.contracts,
    { allowLocalResources: true }
  );
  db.transaction(() =>
    ContentDocumentStateTable.commit(
      db,
      9,
      stored.revision,
      ContentDocumentStateTable.capture(state)
    )
  )();
  state.destroy();
  const checkpoint = () => {
    const saved = ContentDocumentStateTable.read(db, 9);
    if (!saved) throw new Error("检查点缺失");
    const current = ContentDocumentStateTable.restore(saved);
    try {
      const node = readNodeDocument(current).content[0];
      expect(collectNodeDocumentResources(current)).toContain(node.url);
      return node;
    } finally {
      current.destroy();
    }
  };
  db.prepare("UPDATE contents SET content=NULL WHERE id=9").run();
  db.prepare(
    "INSERT INTO content_document_blocks(content_id,block_id,position,content,count) VALUES(9,'html',0,?,0)"
  ).run(JSON.stringify(node));
  expect(await finish()).toMatchObject({ changed: 1 });
  const doc = ContentDocumentTable.read(db, 9);
  if (!doc) throw new Error("原正文不存在");
  expect(doc.content[0].url).toMatch(/^tau-resource:/);
  expect(doc.content[0].tauContract).toBe(legacyContract.id);
  expect(checkpoint()).toMatchObject({
    url: doc.content[0].url,
    tauContract: doc.content[0].tauContract,
  });
  expect(doc.contracts[legacyContract.id]).toEqual(legacyContract.contract);
  expect(await finish("undo")).toMatchObject({ changed: 1 });
  expect(ContentDocumentTable.read(db, 9)?.content).toEqual([node]);
  expect(checkpoint()).toMatchObject({ url: legacy, tauContract: legacyContract.id });
});

it("媒体与表格共用原件，排除项和缺件所在的整行保留原值，补齐后可以重试", async () => {
  await writeFile(join(root, "resources", "skip.pdf"), "excluded");
  db.prepare(
    "INSERT INTO resource_sync_blacklist(file_name,create_time,update_time) VALUES('skip.pdf',1,1)"
  ).run();
  db.prepare(
    "INSERT INTO pdfs(create_time,update_time,is_local,file_path) VALUES(1,1,1,'~/.editor/resources/skip.pdf')"
  ).run();
  const metadata = JSON.stringify({ type: "recording", resourcePath: legacy });
  db.prepare("INSERT INTO audio_note_sources(create_time,update_time,meta_info) VALUES(1,1,?)").run(
    metadata
  );
  const rows = JSON.stringify([
    {
      col: [
        { fileName: "笔记.html", filePath: legacy },
        { fileName: "补充.txt", filePath: "~/.editor/resources/补充.txt" },
      ],
    },
  ]);
  db.prepare("INSERT INTO data_tables(create_time,update_time,columns,rows) VALUES(1,1,?,?)").run(
    JSON.stringify([{ id: "col", type: "attachment" }]),
    rows
  );
  const table = () => String(db.prepare("SELECT rows FROM data_tables").pluck().get());
  expect(await finish()).toMatchObject({ changed: 1, issues: { missing: 1, excluded: 1 } });
  expect(table()).toBe(rows);
  await writeFile(join(root, "resources", "补充.txt"), "补充");
  expect((await finish()).changed).toBe(1);
  const recording = JSON.parse(
    String(db.prepare("SELECT meta_info FROM audio_note_sources").pluck().get())
  );
  expect(JSON.parse(table())[0].col[0]).toEqual({
    fileName: "笔记.html",
    filePath: recording.resourcePath,
  });
  expect(db.prepare("SELECT count(*) FROM resource_blobs").pluck().get()).toBe(2);
});

it("白板绑定声明的本库附件，保留白板协同状态和未声明的字符串", async () => {
  const doc = new Y.Doc({ gc: false }),
    board = new WhiteboardModel(doc);
  const contract = await prepareWhiteboardContract("test", {
    type: "plugin.file",
    dataVersion: 1,
    resources: [{ path: "file", kind: "file" }],
  });
  await board.installContracts({ [contract.id]: contract.contract });
  const id = board.submit([{ type: "create_page", title: "page" }], "test").createdIds[0];
  board.submit(
    [
      {
        type: "create",
        contractId: contract.id,
        parent: { kind: "page", id },
        geometry: { x: 0, y: 0, width: 10, height: 10, rotation: 0 },
        data: { file: legacy, note: "~/.editor/resources/other.png" },
      },
    ],
    "test"
  );
  const bytes = Buffer.from(Y.encodeStateAsUpdate(doc));
  board.dispose();
  doc.destroy();
  db.prepare(
    "INSERT INTO whiteboard_documents(document_id,source_id,baseline_id,epoch,revision,revision_hash,creation_hash,state,contracts,snapshot,create_time,update_time) VALUES('board','test-source','base',0,1,'revision','hash',?,'{}','{}',1,1)"
  ).run(bytes);
  expect(await finish()).toMatchObject({ changed: 1, issues: { missing: 0 } });
  const row = db.prepare("SELECT state,resources FROM whiteboard_documents").get() as {
    state: Buffer;
    resources: string;
  };
  expect(row.state).toEqual(bytes);
  expect(JSON.parse(row.resources)[legacy].reference).toMatch(/^tau-resource:/);
  expect((await finish()).changed).toBe(0);
  await finish("undo");
  expect(db.prepare("SELECT resources FROM whiteboard_documents").pluck().get()).toBe("{}");
});

it("读文件期间修改来源会阻止覆盖，取消不会把未提交行计入进度", async () => {
  add(legacy);
  const { run } = await page("start");
  const source = library();
  await page("next", run, {
    ...source,
    importFile: async (path, check) => {
      const ref = await source.importFile(path, check);
      await page("pause", run);
      return ref;
    },
  });
  expect(url()).toBe(legacy);
  expect((await page("status")).checked).toBe(0);
  await page("start", run);
  const status = await page("next", run, {
    ...source,
    importFile: async (path, check) => {
      const ref = await source.importFile(path, check);
      db.prepare("UPDATE web_link SET url='https://example.org/new' WHERE id=1").run();
      return ref;
    },
  });
  expect(status.issues.changed).toBe(1);
  expect(url()).toBe("https://example.org/new");
});

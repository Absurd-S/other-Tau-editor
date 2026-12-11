import { EHighlightColor } from "@/types/pdf";
// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import schema from "@tau/db-schema/schema/main.sql?raw";
import { auditMainReplicationCatalog } from "@tau/db-schema/main-replication";
import { valueReferences, type ReplicaCheckpoint } from "@tau/db-schema/replication";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { ReplicaRows } from "@tau/database-replication/rows";
import { ReplicaStore } from "@tau/database-replication/store";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { desktopReplicaCodecs } from "../../main/modules/database-replication/codecs";
import { noteValidationPolicies } from "../../main/modules/database-replication/content-validation";
import { managedReplicaDatabase } from "../../main/modules/database-replication/managed";
import { ReplicaResourceFiles } from "../../main/modules/database-replication/resource-files";
import EbookTable from "../../main/modules/tables/ebook";
import { exchange } from "./fixture";
vi.mock("electron");
vi.mock("../../main/modules/video-note-index-queue");
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const dispose of cleanup.splice(0).reverse()) dispose();
});

it.each(["Node", "WASM"])(
  "%s 电子书原件、标注与书签跨端重映射后仍指向同一本书，并保留原件资源引用",
  async backend => {
    const root = mkdtempSync(join(tmpdir(), "tau-ebook-replica-"));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const runtime = backend === "WASM" ? await WasmReplicaRuntime.create() : undefined;
    async function peer(actor: string, checkpoint?: ReplicaCheckpoint) {
      const driver = runtime?.open() ?? new ReplicaDriver({});
      driver.db.exec(schema);
      const catalog = readReplicationCatalog(driver.db);
      const audit = auditMainReplicationCatalog(catalog);
      const policies = noteValidationPolicies(catalog, false, true);
      for (const table of ["ebooks", "ebook_annotations", "ebook_bookmarks"])
        policies[table] = audit.policies[table];
      const store = await ReplicaStore.open(
        driver,
        { source: "books", epoch: "books", actor },
        policies,
        checkpoint,
        undefined,
        desktopReplicaCodecs
      );
      cleanup.push(() => store.close());
      store.reconcile();
      return store;
    }
    const left = await peer("left");
    const file = join(root, "source.epub");
    writeFileSync(file, "original ebook bytes");
    const reference = await new ReplicaResourceFiles(left, join(root, "resources")).importFile(
      file,
      () => undefined
    );
    const right = await peer("right", left.checkpoint());
    right.driver.db.prepare("INSERT INTO sqlite_sequence(name,seq)VALUES('ebooks',100)").run();
    const db = managedReplicaDatabase(left);
    const book = db.transaction(() => {
      const book = EbookTable.createEbook(db, {
        isLocal: true,
        fileName: "book.epub",
        filePath: reference,
        remoteUrl: "",
        title: "Original",
        tags: ["reading"],
      });
      EbookTable.addAnnotation(db, {
        bookId: book.id,
        cfi: "chapter:1",
        spineIndex: 1,
        chapterTitle: "Chapter",
        progress: 0.2,
        quoteText: "Quote",
        quoteContext: {},
        color: EHighlightColor.Yellow,
        style: "highlight",
        notes: [],
      });
      EbookTable.addBookmark(db, {
        bookId: book.id,
        cfi: "chapter:2",
        spineIndex: 2,
        chapterTitle: "Next",
        excerpt: "Bookmark",
        progress: 0.4,
      });
      return book;
    })();
    await exchange(left, right);
    const remote = EbookTable.getEbookList(right.driver.db)[0];
    expect(remote.id).not.toBe(book.id);
    expect(remote.filePath).toBe(reference);
    expect(
      EbookTable.getAnnotations(right.driver.db, remote.id).map(note => note.quoteText)
    ).toEqual(["Quote"]);
    expect(EbookTable.getBookmarks(right.driver.db, remote.id).map(mark => mark.excerpt)).toEqual([
      "Bookmark",
    ]);
    const row = [...new ReplicaRows(right.driver.db, right.profile).inTable("ebooks")][0];
    if (!row) throw new Error("电子书事实未到达");
    const references = Object.values(row.fields).flatMap(field => valueReferences(field.value));
    expect(references.some(ref => ref.target.table === "resource_blobs" && ref.required)).toBe(
      true
    );
    const remoteDb = managedReplicaDatabase(right);
    remoteDb.transaction(() =>
      EbookTable.updateEbookFile(remoteDb, { id: remote.id, fileName: "renamed.epub" })
    )();
    await exchange(right, left);
    expect(EbookTable.getEbookById(db, book.id)?.fileName).toBe("renamed.epub");
  }
);

// @vitest-environment node
import { expect, it, vi } from "vitest";
vi.mock("electron");
vi.mock("../../main/modules/video-note-index-queue");
import Database from "better-sqlite3";
import * as Y from "yjs";
import { join, resolve } from "node:path";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import {
  createInitialNodeDocument,
  readNodeDocument,
  readDocumentIdentity,
  base64ToBytes,
  type ContentNode,
} from "@tau/collaboration";
import { prepareContentContract } from "@tau/db-schema/content-contracts";
import schema from "@tau/db-schema/schema/main.sql?raw";
import { ContentDocumentTable } from "../../main/modules/tables/content-document";
import {
  LibraryHistory,
  captureLibraryHistory,
} from "../../main/modules/content-runtime/library-history";
import { CollaborationLocalStore } from "../../main/modules/collaboration/local-store";
import { HistoryResourceSets } from "../../main/modules/content-runtime/history-resources";
import { nativeResourcePort } from "./native-resource-port";
import { prepareLibraryContentResources } from "../../../../mobile/src/services/library-content-resources";
import {
  ContentSaveSnapshot,
  normalizeContentStateRead,
  type ContentStateReadResponse,
} from "../../../../mobile/src/services/content-document-state";
import type { ContentDetailResponse } from "../../../../mobile/src/types";
import { requestMobileReplicaRegistration } from "../../../../mobile/src/services/replica-registration";
import { setActiveDatabase } from "../../../../mobile/src/services/database-runtime";
import { ReplicaRegistrations } from "@tau/database-replication/registration";
import { noteValidationPolicies } from "../../main/modules/database-replication/content-validation";
import { auditMainReplicationCatalog } from "@tau/db-schema/main-replication";
import SCHEMA_REVISION from "@tau/db-schema/schema/main-version.json";

const hash = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex");
it("移动普通登记通过共用批注准备和Rust事务保全旧笔记与截图，重开重试保持身份和原字节", async () => {
  const directory = resolve("../../output/replica-business/mobile-pdf-annotation", randomUUID()),
    file = join(directory, "main.db"),
    capture = join(directory, "resources", "original.png"),
    bytes = Buffer.from([137, 80, 78, 71, 0, 255, 128]),
    pdfPath = join(directory, "resources", "original.pdf"),
    pdfBytes = Buffer.from("%PDF-1.7\nlegacy mobile original\0");
  mkdirSync(join(directory, "resources"), { recursive: true });
  writeFileSync(capture, bytes);
  writeFileSync(pdfPath, pdfBytes);
  const db = new Database(file);
  db.exec(schema);
  db.exec(
    "INSERT INTO library_identity VALUES(1,'library','base',NULL,1);INSERT INTO schema_meta VALUES('local_generation','generation',1);INSERT INTO pdfs(id,create_time,update_time,is_local)VALUES(7,1,2,1)"
  );
  db.prepare("UPDATE pdfs SET file_path=? WHERE id=7").run(pdfPath);
  for (let id = 8; id < 25; id++)
    db.prepare(
      "INSERT INTO pdfs(id,create_time,update_time,is_local,file_path)VALUES(?,1,2,1,?)"
    ).run(id, pdfPath);
  db.prepare("INSERT INTO schema_meta VALUES('main_schema_version',?,1)").run(
    String(SCHEMA_REVISION)
  );
  db.prepare(
    'INSERT INTO pdf_annotations(id,create_time,update_time,pdf_id,page_num,annotation_payload,notes,area_data)VALUES(1,9007199254740993,2,7,0,\'{"id":"old-engine"}\',?,?)'
  ).run(
    JSON.stringify([
      {
        id: "old-note",
        note: [
          { type: "paragraph", children: [{ text: "旧移动笔记", bold: true }] },
          { type: "image", url: capture, children: [{ text: "" }] },
        ],
      },
    ]),
    JSON.stringify({ captureUrl: capture })
  );
  const before = db.prepare("SELECT * FROM pdf_annotations").safeIntegers(true).get();
  db.close();
  const port = nativeResourcePort(directory, join(directory, "native.log"), {
      test: "database::capture::tests::native_capture_ports",
      environment: { TAU_NATIVE_CAPTURE_DB: file },
      marker: "TAU_NATIVE_CAPTURE_REPLY:",
    }),
    values = new Map<string, string>(),
    registrations = new ReplicaRegistrations({
      read: async key => values.get(key),
      compare: async (key, expected, value) => {
        if (values.get(key) !== expected) return false;
        values.set(key, value);
        return true;
      },
    }),
    names: Record<string, string> = {
      replica_registration_observe: "registrationObserve",
      replica_registration_prepare: "registrationPrepare",
      replica_pdf_annotations: "pdfAnnotations",
      replica_pdf_sources: "pdfSources",
      library_resource: "libraryResource",
    };
  setActiveDatabase("library");
  try {
    const input = {
      context: { database: "library", generation: "generation", version: 0 },
      check: () => undefined,
      enrollment: { initialization: "create" as const, providerId: "test.storage" },
      registrations,
      transport: <T>(command: string, args?: Record<string, unknown>) => {
        if (!names[command]) throw new Error(`unexpected native command ${command}`);
        return port.request<T>({
          action: names[command],
          ...(command === "library_resource"
            ? { payload: args?.payload }
            : { request: args?.payload }),
          ...(command === "replica_registration_observe" ? (args?.payload as object) : {}),
        });
      },
      policies: (catalog: Parameters<typeof noteValidationPolicies>[0]) => {
        const policies = noteValidationPolicies(catalog, false, true),
          audit = auditMainReplicationCatalog(catalog);
        for (const name of [
          "pdfs",
          "pdf_annotations",
          "pdf_bookmarks",
          "recovery_records",
          "recovery_record_parts",
        ])
          policies[name] = audit.policies[name];
        return policies;
      },
    };
    const registered = await requestMobileReplicaRegistration(input);
    const current = new Database(file, { readonly: true });
    try {
      const record = current.prepare("SELECT * FROM pdf_annotations").safeIntegers(true).get() as {
          notes: string;
          area_data: string;
          create_time: bigint;
        },
        notes = JSON.parse(record.notes);
      expect(record.create_time).toBe(9007199254740993n);
      expect(notes[0].note[0].children).toEqual([{ text: "旧移动笔记", bold: true }]);
      expect(JSON.parse(record.area_data).captureUrl).toBe(notes[0].note[1].url);
      const reference = notes[0].note[1].url;
      const original = current
        .prepare("SELECT id FROM recovery_records WHERE table_name='pdf_annotations'")
        .pluck()
        .get() as string;
      const archive = new (
        await import("../../main/modules/database-replication/recovery-rows")
      ).RecoveryRowStore(current, "library", new Set(["pdf_annotations"])).read(original);
      expect(
        archive.values[archive.header.columns.findIndex(column => column.name === "notes")]
      ).toEqual({
        type: "text",
        bytes: new Uint8Array(Buffer.from((before as { notes: string }).notes)),
      });
      expect(readFileSync(capture)).toEqual(bytes);
      const pdfReference = current
        .prepare("SELECT file_path FROM pdfs WHERE id=7")
        .pluck()
        .get() as string;
      expect(pdfReference).toMatch(/^tau-resource:[0-9a-f]{64}$/);
      const pdfOriginalId = current
          .prepare("SELECT id FROM recovery_records WHERE table_name='pdfs'")
          .pluck()
          .get() as string,
        pdfOriginal = new (
          await import("../../main/modules/database-replication/recovery-rows")
        ).RecoveryRowStore(current, "library", new Set(["pdfs"])).read(pdfOriginalId);
      expect(
        pdfOriginal.values[
          pdfOriginal.header.columns.findIndex(column => column.name === "file_path")
        ]
      ).toEqual({ type: "text", bytes: new Uint8Array(Buffer.from(pdfPath)) });
      expect(readFileSync(pdfPath)).toEqual(pdfBytes);
      const preparedPdfs = current
          .prepare("SELECT * FROM pdfs ORDER BY id")
          .safeIntegers(true)
          .all(),
        preparedManifests = current.prepare("SELECT * FROM resource_blobs ORDER BY id").all();
      expect(reference).toMatch(/^tau-resource:[0-9a-f]{64}$/);
      const again = await requestMobileReplicaRegistration(input);
      expect(again.actor).toBe(registered.actor);
      expect(current.prepare("SELECT * FROM pdfs ORDER BY id").safeIntegers(true).all()).toEqual(
        preparedPdfs
      );
      expect(current.prepare("SELECT * FROM resource_blobs ORDER BY id").all()).toEqual(
        preparedManifests
      );
      expect(current.prepare("SELECT * FROM pdf_annotations").safeIntegers(true).get()).toEqual(
        record
      );
      expect(
        current
          .prepare("SELECT id FROM recovery_records WHERE table_name='pdf_annotations'")
          .pluck()
          .all()
      ).toEqual([original]);
    } finally {
      current.close();
    }
  } finally {
    await port.close();
    setActiveDatabase("");
  }
}, 120_000);

it.runIf(process.env.TAU_MOBILE_RESOURCE_INPUT_PRESSURE === "1")(
  "真实正文通过移动资源准备和Rust新建冷写，在同路径覆盖、回滚、确认丢失和重开后逐版保持资源原件",
  async () => {
    const prior = JSON.parse(
        readFileSync(
          resolve("../../output/replica-business/mobile-history-preparation-latest.json"),
          "utf8"
        )
      ) as { path: string },
      sourceFile = join(prior.path, "library.db"),
      sourceHash = hash(readFileSync(sourceFile)),
      source = new Database(sourceFile, { readonly: true, fileMustExist: true }),
      directory = resolve("../../output/replica-business/mobile-resource-input", randomUUID());
    mkdirSync(join(directory, "resources"), { recursive: true });
    const dbFile = join(directory, "main.db"),
      db = new Database(dbFile);
    db.exec(schema);
    db.pragma("foreign_keys=ON");
    db.exec(
      "INSERT INTO library_identity VALUES(1,'library','base',NULL,1);INSERT INTO schema_meta VALUES('local_generation','generation',1)"
    );
    for (const row of source.prepare("SELECT id,manifest FROM resource_blobs").all() as {
      id: string;
      manifest: string;
    }[])
      db.prepare("INSERT INTO resource_blobs VALUES(?,?)").run(row.id, row.manifest);
    const ids = source
        .prepare("SELECT content_id FROM content_document_states ORDER BY content_id")
        .pluck()
        .all() as number[],
      port = nativeResourcePort(directory, join(directory, "native.log")),
      context = { database: "library", generation: "generation", version: 0 },
      scope = { expectedDatabaseName: "library", expectedGeneration: "generation" },
      image = await prepareContentContract("test.mobile-image", {
        type: "image",
        dataVersion: 1,
        kind: "block",
        isVoid: true,
        resources: [{ path: "url", kind: "image" }],
      }),
      samples: {
        id: number;
        sourceId: number;
        documentId: string;
        states: { hash: string; content: ContentNode[] }[];
      }[] = [],
      resources: { reference: string; hash: string }[] = [];
    let writes = 0,
      rollbacks = 0,
      acks = 0,
      reopens = 0;
    const read = (id: number) =>
      port.request<{ detail: ContentDetailResponse; state: ContentStateReadResponse | null }>({
        action: "readContent",
        id,
      });
    try {
      for (let index = 0; index < 6; index++) {
        const sourceId = ids[index % ids.length];
        if (sourceId === undefined) throw new Error("actual source body absent");
        const original = ContentDocumentTable.read(source, sourceId);
        if (!original) throw new Error("actual source projection absent");
        const path = join(directory, "resources", `same-path-${index}.bin`);
        let currentNodes: ContentNode[] = [
          ...structuredClone(original.content),
          {
            type: "image",
            tauContract: image.id,
            url: path,
            children: [{ type: "formatted", text: "" }],
          },
        ];
        const contracts = { ...original.contracts, [image.id]: image.contract };
        const prepare = async (nodes: ContentNode[]) =>
          prepareLibraryContentResources(nodes, contracts, {
            check: () => undefined,
            prepare: async reference => {
              if (reference.startsWith("tau-resource:")) return reference;
              const result = await port.request<{ reference: string }>({
                action: "import",
                reference,
              });
              resources.push({ reference: result.reference, hash: hash(readFileSync(reference)) });
              return result.reference;
            },
          });
        writeFileSync(path, Buffer.alloc(64 * 1024 + index, index));
        const created = await prepare(currentNodes),
          id = await port.request<number>({
            action: "createContent",
            payload: { ...created, resourceScope: scope, count: 0 },
          });
        const initial = await read(id);
        let head = initial.detail;
        if (!head.documentId || !head.revision || !head.contracts)
          throw new Error("native content identity missing");
        const doc = await createInitialNodeDocument(
            { sourceId: "library", documentId: head.documentId, revision: head.revision },
            {
              title: head.documentTitle ?? "",
              bannerBg: "",
              bannerPosition: "center",
              content: head.content as ContentNode[],
            },
            head.contracts,
            { allowLocalResources: true }
          ),
          identity = readDocumentIdentity(doc);
        const baseline = ContentSaveSnapshot.capture(doc, head, context),
          first = await baseline.prepare();
        await port.request({
          action: "updateContent",
          payload: {
            ...first,
            expectedDatabaseName: "library",
            expectedGeneration: "generation",
            count: 0,
          },
        });
        head = (await read(id)).detail;
        doc.destroy();
        const sample = {
          id,
          sourceId,
          documentId: head.documentId ?? "",
          states: [{ hash: first.documentState.hash, content: first.content }],
        };
        samples.push(sample);
        for (let round = 0; round < 24; round++) {
          const originalHead = await read(id);
          head = originalHead.detail;
          currentNodes = structuredClone(head.content as ContentNode[]);
          const last = currentNodes.at(-1);
          if (!last) throw new Error("image node absent");
          last.url = path;
          writeFileSync(
            path,
            Buffer.concat([
              Buffer.alloc(64 * 1024, index),
              Buffer.from(`[resource:${index}:${round}]`),
            ])
          );
          const prepared = await prepare(currentNodes),
            payload = {
              ...prepared,
              contentId: id,
              expectedRevision: head.revision,
              expectedDocumentId: head.documentId,
              expectedSourceId: "library",
              expectedDatabaseName: "library",
              expectedGeneration: "generation",
              count: 0,
            };
          if (round % 6 === 0) {
            await port.request({ action: "failContent" });
            await expect(port.request({ action: "updateContent", payload })).rejects.toThrow(
              "native content fault"
            );
            await port.request({ action: "resumeContent" });
            expect((await read(id)).detail.revision).toBe(head.revision);
            rollbacks++;
          }
          await port.request({ action: "updateContent", payload });
          writes++;
          if (round % 7 === 2) {
            await port.request({ action: "updateContent", payload });
            acks++;
          }
          const updated = await read(id),
            base = await normalizeContentStateRead(updated.state, {
              sourceId: "library",
              documentId: sample.documentId,
            });
          if (!base) throw new Error("checkpoint missing");
          const snapshot = await ContentSaveSnapshot.reconcile(updated.detail, context, base),
            converted = await snapshot.prepare(),
            replayed = new Y.Doc({ gc: false });
          try {
            Y.applyUpdate(replayed, base64ToBytes(converted.documentState.state));
            expect(readDocumentIdentity(replayed)).toEqual(identity);
            expect(readNodeDocument(replayed).content).toEqual(prepared.content);
          } finally {
            replayed.destroy();
          }
          await port.request({
            action: "updateContent",
            payload: {
              ...converted,
              expectedDatabaseName: "library",
              expectedGeneration: "generation",
              count: 0,
            },
          });
          sample.states.push({ hash: converted.documentState.hash, content: converted.content });
          if (round % 6 === 5) {
            await port.request({ action: "reopen" });
            reopens++;
          }
        }
      }
      const historyStore = new CollaborationLocalStore(join(directory, "archive-cache.db"));
      try {
        captureLibraryHistory(db, historyStore, undefined, false);
        const history = new LibraryHistory(db),
          sets = new HistoryResourceSets(db);
        for (const sample of samples) {
          const versions = db
            .prepare(
              "SELECT sequence,id FROM content_history_versions WHERE document_id=? ORDER BY sequence"
            )
            .all(sample.documentId) as { sequence: number; id: string }[];
          const expected = new Map(sample.states.map(state => [state.hash, state])),
            observed = new Set<string>();
          for (const version of versions) {
            const doc = history.replay(sample.documentId, version.sequence);
            try {
              const digest = hash(Y.encodeStateAsUpdate(doc)),
                state = expected.get(digest);
              if (!state)
                throw new Error("archived state was not generated by an accepted cold write");
              observed.add(digest);
              expect(readNodeDocument(doc).content).toEqual(state.content);
            } finally {
              doc.destroy();
            }
            expect(sets.prepareVersion(version.id).unresolved).toEqual([]);
          }
          expect([...observed].sort()).toEqual([...expected.keys()].sort());
        }
      } finally {
        historyStore.db.close();
      }
      for (const resource of resources) {
        const path = await port.request<string>({
          action: "resolve",
          reference: resource.reference,
        });
        expect(hash(readFileSync(path))).toBe(resource.hash);
      }
      expect(hash(readFileSync(sourceFile))).toBe(sourceHash);
      expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
      expect(db.pragma("foreign_key_check")).toEqual([]);
      const report = {
        directory,
        sourceFile,
        sourceHash,
        documents: samples.length,
        rounds: 24,
        writes,
        rollbacks,
        acks,
        reopens,
        historyVersions: Number(
          db.prepare("SELECT count(*) FROM content_history_versions").pluck().get()
        ),
        resources: resources.length,
        samePathOriginalsKept: true,
        nativeBusinessWrites: true,
        eachVersionReplayed: true,
        sourceUnchanged: true,
        samples,
        resourceRecords: resources,
        fullObjectiveComplete: false,
      };
      writeFileSync(join(directory, "summary.json"), JSON.stringify(report, null, 2));
      writeFileSync(
        resolve("../../output/replica-business/mobile-resource-input-latest.json"),
        JSON.stringify(report, null, 2)
      );
    } finally {
      await port.close();
      db.close();
      source.close();
    }
  },
  240000
);

// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import type DatabaseType from "better-sqlite3";
import type { ReplicaResourceFiles } from "../../main/modules/database-replication/resource-files";
const host = vi.hoisted(() => ({
  directory: "",
  databases: new Map<string, DatabaseType.Database>(),
  resources: new Map<string, ReplicaResourceFiles>(),
}));
vi.mock("electron", () => ({
  app: { getPath: () => host.directory },
  BrowserWindow: { getAllWindows: () => [], fromWebContents: () => ({ id: 1 }) },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
}));
vi.mock("../../main/modules/database", () => ({
  default: {
    databases: host.databases,
    getDatabase: (name: string) => host.databases.get(name),
    replicaIncludes: (name: string, table: string) =>
      host.databases.has(name) &&
      ["resource_blobs", "content_document_states", "content_history_resources"].includes(table),
    importReplicaResource: (name: string, path: string, check: () => void) => {
      const files = host.resources.get(name);
      if (!files) throw new Error("resource service missing");
      return files.importFile(path, check);
    },
    resolveReplicaResource: (name: string, reference: string, check: () => void) => {
      const files = host.resources.get(name);
      if (!files) throw new Error("resource service missing");
      return files.resolve(reference, check);
    },
    replicaResourceContext: (name: string) => {
      const db = host.databases.get(name);
      if (!db) throw new Error("document task database missing");
      return { directory: dirname(db.name), home: dirname(host.directory), locationId: name };
    },
  },
}));
vi.mock("../../main/utils/PathUtil", () => ({ default: { getAppDir: () => host.directory } }));
vi.mock("../../main/modules/video-note-index-queue");
import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import indexSchema from "@tau/db-schema/schema/index.sql?raw";
import { canonicalJson } from "@tau/db-schema/replication";
import { prepareContentContract } from "@tau/db-schema/content-contracts";
import { resourceInputFixture } from "./resource-input-fixture";
import { executeDatabaseCommand } from "../../main/modules/database-command";
import CardTable from "../../main/modules/tables/card";
import TodoGroupTable from "../../main/modules/tables/todo-group";
import CalendarTable from "../../main/modules/tables/calendar";
import CalendarEventTable from "../../main/modules/tables/calendar-event";
import { promoteDocTask, setContentExcluded } from "../../main/modules/doc-tasks/settings";
import { createEvent } from "../../main/modules/task-assistant/calendar";
import {
  startLocalReplicaRelay,
  LoopbackReplicaProvider,
} from "../../main/modules/database-replication/local-relay";
import type { ReplicaObjectProvider } from "@tau/database-replication/transport";
import type { CheckListElement, CheckListItemElement } from "@tau/editor/extensions/list";
import type { ParagraphElement } from "@tau/editor/api";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  host.databases.clear();
  host.resources.clear();
  vi.restoreAllMocks();
});

it.runIf(process.env.TAU_DOCUMENT_TASKS_PRESSURE === "1")(
  "完整规则下两端离线转出正文任务树、排除和关联日程经提交失败与HTTP故障保持同一身份",
  async () => {
    const root = resolve("../../output/replica-business/document-tasks-pressure", randomUUID());
    mkdirSync(root, { recursive: true });
    host.directory = root;
    const relay = await startLocalReplicaRelay({ database: join(root, "relay.db") });
    cleanup.push(() => relay.close());
    const actual = new LoopbackReplicaProvider(relay.url, relay.token),
      fault = { offline: false, lost: false },
      puts: string[] = [];
    let commitFailures = 0,
      lostAcks = 0;
    const provider: ReplicaObjectProvider = {
      get: name => actual.get(name),
      list: (...args) => actual.list(...args),
      async putImmutable(name, bytes) {
        if (fault.offline) throw new Error("document tasks HTTP 503");
        puts.push(name);
        await actual.putImmutable(name, bytes);
        if (fault.lost) {
          fault.lost = false;
          lostAcks++;
          throw new Error("document tasks upload acknowledgement lost");
        }
      },
    };
    const fixture = resourceInputFixture(host, cleanup, true),
      left = await fixture.peer(root, "left", provider);
    const itemContract = await prepareContentContract("tau.task-pressure.item", {
        type: "check-list-item",
        kind: "block",
        dataVersion: 1,
      }),
      listContract = await prepareContentContract("tau.task-pressure.list", {
        type: "check-list",
        kind: "block",
        dataVersion: 1,
      }),
      paragraphContract = await prepareContentContract("tau.task-pressure.paragraph", {
        type: "paragraph",
        kind: "block",
        dataVersion: 1,
      });
    const documents: string[] = [];
    const paragraph = (id: string) => ({
      type: "paragraph" as const,
      collabId: `${id}-text`,
      tauContract: paragraphContract.id,
      children: [{ type: "formatted" as const, text: id }],
    });
    const list = (id: string, children: CheckListItemElement[]) => ({
      type: "check-list" as const,
      collabId: id,
      tauContract: listContract.id,
      children,
    });
    const task = (
      taskId: string,
      collabId: string,
      title: string,
      checked: boolean,
      children?: CheckListElement
    ) => ({
      type: "check-list-item" as const,
      collabId,
      tauContract: itemContract.id,
      taskId,
      checked,
      children: children
        ? ([paragraph(title), children] as [ParagraphElement, CheckListElement])
        : ([paragraph(title)] as [ParagraphElement]),
    });
    for (let document = 0; document < 2; document++) {
      const content = [
        list(
          `list-${document}`,
          Array.from({ length: 8 }, (_, round) =>
            task(
              `task-${round}`,
              `root-${round}`,
              `root-${document}-${round}`,
              false,
              list(`nested-${round}`, [
                task(
                  `child-${round}`,
                  `child-${round}`,
                  `child-${document}-${round}`,
                  round % 2 === 0
                ),
              ])
            )
          )
        ),
      ];
      const card = await executeDatabaseCommand(
        left.db,
        CardTable.getListenEvents()["create-card"],
        left.db,
        {
          content,
          tags: [],
          isTop: false,
          count: 0,
          contracts: {
            [itemContract.id]: itemContract.contract,
            [listContract.id]: listContract.contract,
            [paragraphContract.id]: paragraphContract.contract,
          },
        }
      );
      documents.push(fixture.documentId(left, card.contentId));
      await fixture.prepareAndClose(left, card.contentId);
    }
    left.db.transaction(() => {
      TodoGroupTable.createGroup(left.db, { title: "promotion group" });
      CalendarTable.createDirectory(left.db, { title: "promotion calendar" });
    })();
    const baseline = left.store.checkpoint(),
      shift = (base: number) => (db: Database.Database) => {
        for (const table of [
          "contents",
          "cards",
          "todo_item",
          "todo_group",
          "calendar",
          "calendar_event",
        ])
          db.prepare("INSERT OR REPLACE INTO sqlite_sequence(name,seq)VALUES(?,?)").run(
            table,
            base
          );
      };
    let right = await fixture.peer(root, "right", provider, baseline, false, shift(1000));
    const oracle = await fixture.peer(root, "oracle", provider, baseline, true, shift(2000)),
      indexes = [new Database(":memory:"), new Database(":memory:")];
    for (const index of indexes) {
      index.exec(indexSchema);
      cleanup.push(() => {
        index.close();
      });
    }
    for (const side of [left, right, oracle]) await side.sync.start();
    for (let pass = 0; pass < 3; pass++)
      for (const side of [left, right, oracle]) await side.sync.flush();
    for (const side of [left, right, oracle]) await side.sync.stop();
    const body = (side: typeof left, document: string) => fixture.localContent(side, document),
      group = (side: typeof left) =>
        Number(
          side.db.prepare("SELECT id FROM todo_group WHERE title='promotion group'").pluck().get()
        ),
      calendar = (side: typeof left) =>
        Number(
          side.db.prepare("SELECT id FROM calendar WHERE title='promotion calendar'").pluck().get()
        );
    for (const [actor, side] of [left, right].entries()) {
      host.directory = side.directory;
      for (let round = 0; round < 8; round++) {
        const contentId = body(side, documents[round % 2]);
        const promote = () =>
          side.db.transaction(() => {
            const result = promoteDocTask(
              side.db,
              indexes[actor],
              contentId,
              `task-${round}`,
              group(side)
            );
            if (!result.ok) throw new Error(`actual promotion failed: ${result.reason}`);
            return result.todoId;
          })();
        if (round % 2 === 0) {
          const rows = canonicalJson(side.store.logicalRows()),
            frames = side.store.frames();
          side.db.exec(
            "CREATE TEMP TABLE task_commit_parent(id INTEGER PRIMARY KEY);CREATE TEMP TABLE task_commit_child(parent INTEGER REFERENCES task_commit_parent(id) DEFERRABLE INITIALLY DEFERRED);CREATE TEMP TRIGGER fail_task_commit AFTER INSERT ON main.doc_task_settings BEGIN INSERT INTO task_commit_child VALUES(-1);END"
          );
          expect(promote).toThrow("FOREIGN KEY constraint failed");
          expect(canonicalJson(side.store.logicalRows())).toBe(rows);
          expect(side.store.frames()).toEqual(frames);
          side.db.exec(
            "DROP TRIGGER fail_task_commit;DROP TABLE task_commit_child;DROP TABLE task_commit_parent"
          );
          commitFailures++;
        }
        promote();
        const createdAt = Number(
          side.db.prepare("SELECT create_time FROM contents WHERE id=?").pluck().get(contentId)
        );
        side.db.transaction(() =>
          createEvent(side.db, {
            calendarId: calendar(side),
            title: `document-event-${actor}-${round}`,
            start: "2030-01-01",
            end: "2030-01-02",
            allDay: true,
            taskRef: { kind: "document", contentId, createdAt, taskId: `task-${round}` },
          })
        )();
        await fixture.prepareAndClose(side, contentId);
      }
    }
    left.db.transaction(() => setContentExcluded(left.db, body(left, documents[0]), true))();
    const inputs = [...left.store.frames(), ...right.store.frames()];
    for (const frame of inputs.toReversed()) {
      await oracle.store.receive(frame);
      await oracle.store.receive(frame);
    }
    oracle.store.reconcile();
    const drain = async () => {
      for (let pass = 0; pass < 4; pass++)
        for (const side of [left, right]) await side.sync.flush();
    };
    fault.offline = true;
    await expect(left.sync.start()).rejects.toThrow("document tasks HTTP 503");
    fault.offline = false;
    fault.lost = true;
    await expect(left.sync.flush()).rejects.toThrow("document tasks upload acknowledgement lost");
    await right.sync.start();
    await drain();
    const verify = (side: typeof left) => {
      expect(canonicalJson(side.store.logicalRows())).toBe(
        canonicalJson(oracle.store.logicalRows())
      );
      expect(side.store.outcomes().every(outcome => outcome.status === "applied")).toBe(true);
      expect(side.db.pragma("integrity_check", { simple: true })).toBe("ok");
      expect(side.db.pragma("foreign_key_check")).toEqual([]);
      expect(
        side.db
          .prepare("SELECT count(*) FROM todo_item WHERE document_task_origin IS NOT NULL")
          .pluck()
          .get()
      ).toBe(16);
      expect(
        side.db
          .prepare("SELECT count(*) FROM todo_note_link WHERE document_task_origin IS NOT NULL")
          .pluck()
          .get()
      ).toBe(8);
      expect(side.db.prepare("SELECT count(*) FROM doc_task_calendar_link").pluck().get()).toBe(16);
      for (const document of documents) {
        const contentId = body(side, document);
        expect(
          side.db.prepare("SELECT ref_count FROM contents WHERE id=?").pluck().get(contentId)
        ).toBe(5);
        expect(
          side.db
            .prepare(
              "SELECT count(*) FROM doc_task_settings WHERE content_id=? AND kind='promoted'"
            )
            .pluck()
            .get(contentId)
        ).toBe(8);
      }
      expect(
        side.db
          .prepare(
            "SELECT count(*) FROM todo_item child JOIN todo_item parent ON parent.id=child.parent_id WHERE child.document_task_origin IS NOT NULL AND parent.document_task_origin IS NOT NULL"
          )
          .pluck()
          .get()
      ).toBe(8);
    };
    for (const side of [left, right, oracle]) verify(side);
    await right.sync.stop();
    left.db.transaction(() => setContentExcluded(left.db, body(left, documents[0]), false))();
    for (let round = 0; round < 8; round++) {
      const id = Number(
        left.db
          .prepare("SELECT id FROM calendar_event WHERE title=?")
          .pluck()
          .get(`document-event-0-${round}`)
      );
      left.db.transaction(() => CalendarEventTable.deleteEvent(left.db, id))();
    }
    await left.sync.flush();
    await right.sync.start();
    await drain();
    for (const frame of [...left.store.frames(), ...right.store.frames()].toReversed())
      await oracle.store.receive(frame);
    oracle.store.reconcile();
    for (const side of [left, right, oracle]) {
      expect(
        side.db
          .prepare("SELECT count(*) FROM doc_task_settings WHERE kind='excluded'")
          .pluck()
          .get()
      ).toBe(0);
      expect(side.db.prepare("SELECT count(*) FROM doc_task_calendar_link").pluck().get()).toBe(8);
      expect(canonicalJson(side.store.logicalRows())).toBe(
        canonicalJson(oracle.store.logicalRows())
      );
    }
    for (const side of [left, right]) await side.sync.stop();
    await right.close();
    right = await fixture.peer(root, "right", provider);
    const before = puts.length;
    await right.sync.start();
    expect(puts.length - before).toBe(0);
    expect(canonicalJson(right.store.logicalRows())).toBe(canonicalJson(left.store.logicalRows()));
    expect(commitFailures).toBe(8);
    expect(lostAcks).toBe(1);
    writeFileSync(
      join(root, "summary.json"),
      JSON.stringify(
        {
          passed: true,
          fullProfile: true,
          documents,
          offlinePromotions: 16,
          promotedTrees: 8,
          retainedTodos: 16,
          scheduledEvents: 16,
          deletedEvents: 8,
          commitFailures,
          lostAcks,
          reverseDuplicateInputs: inputs.length,
          coldPuts: puts.length - before,
        },
        null,
        2
      )
    );
  },
  240000
);

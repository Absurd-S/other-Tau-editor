// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import "../../../src/test-setup";
vi.mock("electron");
vi.mock("../../main/modules/video-note-index-queue");
import Database from "better-sqlite3";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { canonicalJson } from "@tau/db-schema/replication";
import { ensureMainSchema } from "../../main/modules/main-schema";
import CalendarEventTable from "../../main/modules/tables/calendar-event";
import TodoCalendarSyncTable from "../../main/modules/tables/todo-calendar-sync";
import TodoItemTable from "../../main/modules/tables/todo-item";
import { AutomaticReplicaSync } from "@tau/database-replication/transport";
import {
  startLocalReplicaRelay,
  LoopbackReplicaProvider,
} from "../../main/modules/database-replication/local-relay";
import {
  calendarRecordReplica,
  closeCalendarRecordReplicas,
  manualEvent,
  marker,
  type CalendarRecordReplica,
} from "./calendar-records-fixture";
import { setImmediate } from "node:timers/promises";
import TodoRecurrenceTable from "../../main/modules/tables/todo-recurrence";
import TodoRecurrenceCompletionTable from "../../main/modules/tables/todo-recurrence-completion";
import PomodoroPresetTable from "../../main/modules/tables/pomodoro-preset";
import PomodoroSessionTable from "../../main/modules/tables/pomodoro-session";
import CalendarGroupTable from "../../main/modules/tables/calendar-group";
import CalendarTable from "../../main/modules/tables/calendar";
import { TaskAssistantEngine, readTask } from "../../main/modules/task-assistant/engine";
import { dateTime } from "../../main/modules/task-assistant/common";
import type { ReplicaObjectProvider } from "@tau/database-replication/transport";
import {
  readTaskInstance,
  queryOccurrenceStates,
} from "../../main/modules/task-assistant/occurrences";
import type { TaskWriteName } from "@tau/shared/task-assistant";

afterEach(closeCalendarRecordReplicas);
const frameHash = (replica: CalendarRecordReplica) => {
  const hash = createHash("sha256");
  for (const frame of replica.store.frames()) hash.update(frame);
  return hash.digest("hex");
};
const operationHash = (replica: CalendarRecordReplica) => {
  const hash = createHash("sha256");
  for (const row of replica.db.prepare("SELECT * FROM operation ORDER BY id").iterate())
    hash.update(JSON.stringify(row));
  return hash.digest("hex");
};
const manualRows = (replica: CalendarRecordReplica) =>
  replica.db
    .prepare(
      "SELECT r.title,r.color,r.create_time,r.update_time,r.start_date,r.end_date,r.start_time,r.end_time,e.title AS visible_title,e.color AS visible_color FROM calendar_event_records r JOIN calendar_event e ON e.id=r.id ORDER BY r.title"
    )
    .all();
function shift(db: Database.Database, value: number) {
  db.prepare("DELETE FROM sqlite_sequence WHERE name='calendar_event'").run();
  db.prepare("INSERT INTO sqlite_sequence(name,seq)VALUES('calendar_event',?)").run(value);
}
function integrity(replica: CalendarRecordReplica) {
  expect(replica.db.pragma("integrity_check", { simple: true })).toBe("ok");
  expect(replica.db.pragma("foreign_key_check")).toEqual([]);
  expect(
    replica.db.prepare("SELECT active FROM replica_install_context WHERE id='main'").pluck().get()
  ).toBe(0);
}

it.runIf(
  process.env.TAU_CALENDAR_AUTHORITY_STRESS === "1" ||
    process.env.TAU_STAGE3_BUSINESS_STRESS === "1"
)(
  "三个不同编号池在持续 HTTP 同步下生成本机标记、并发改字段、删除旧编辑和新生命期恢复仍一致",
  async () => {
    const directory = resolve(
      "../../output/replica-business/calendar-authority-pressure",
      randomUUID()
    );
    mkdirSync(directory, { recursive: true });
    const count = 72;
    const fullProfile = process.env.TAU_STAGE3_BUSINESS_STRESS === "1";
    const left = await calendarRecordReplica("a", undefined, join(directory, "left.db"), {
        fullProfile,
        initialize: db => {
          for (let at = 1; at < count; at++)
            db.prepare(
              "INSERT INTO todo_item(group_id,title,type,create_time,update_time)VALUES(1,?,'recurring',?,?)"
            ).run(`record-task-${at}`, 100 + at, 100 + at);
        },
      }),
      checkpoint = left.store.checkpoint(),
      right = await calendarRecordReplica("b", checkpoint, join(directory, "right.db"), {
        fullProfile,
        initialize: db => shift(db, 10000),
      }),
      fault = { fail: false };
    const thirdFile = join(directory, "third.db");
    let third = await calendarRecordReplica("c", checkpoint, thirdFile, {
      fullProfile,
      initialize: db => shift(db, 20000),
      fault,
    });
    const task = (at: number) => (at ? `record-task-${at}` : "record-task");
    for (let at = 0; at < count; at++) {
      for (const [replica, prefix, clockBase] of [
        [left, "a", 5000],
        [right, "b", 1000],
      ] as const) {
        const clock = vi.spyOn(Date, "now").mockReturnValue(clockBase + at);
        try {
          manualEvent(replica, `${prefix}-event-${at}`);
          const activity = operationHash(replica);
          marker(replica, task(at));
          expect(operationHash(replica)).toBe(activity);
        } finally {
          clock.mockRestore();
        }
      }
      marker(third, task(at));
    }
    expect(left.store.frames()).toHaveLength(count);
    expect(right.store.frames()).toHaveLength(count);
    expect(third.store.frames()).toEqual([]);
    let rollbacks = 0,
      reopens = 0,
      duplicates = 0;
    const inputs = [...left.store.frames(), ...right.store.frames()].reverse(),
      held = inputs.filter((_frame, index) => index % 13 === 0),
      available = inputs.filter((_frame, index) => index % 13 !== 0);
    for (let at = 0; at < available.length; at += 2) {
      for (const frame of available.slice(at, at + 2)) {
        await third.store.receive(frame);
        if (at % 10 === 0) {
          await third.store.receive(frame);
          duplicates++;
        }
      }
      if (at % 8 === 0) {
        const before = canonicalJson(third.store.logicalRows()),
          rows = manualRows(third);
        fault.fail = true;
        expect(() => third.store.reconcile()).toThrow("after-calendar-projection");
        rollbacks++;
        expect(canonicalJson(third.store.logicalRows())).toBe(before);
        expect(manualRows(third)).toEqual(rows);
        expect(
          third.db
            .prepare("SELECT active FROM replica_install_context WHERE id='main'")
            .pluck()
            .get()
        ).toBe(0);
      }
      fault.fail = false;
      third.store.reconcile();
      if (at % 32 === 0) {
        third.store.close();
        third = await calendarRecordReplica("c", undefined, thirdFile, { fault, fullProfile });
        reopens++;
      }
    }
    const relay = await startLocalReplicaRelay({ database: join(directory, "relay.db") }),
      syncs: AutomaticReplicaSync[] = [];
    const replicas = [left, right, third];
    const converged = async () =>
      vi.waitFor(
        () => {
          const expected = canonicalJson(left.store.logicalRows());
          for (const replica of [right, third]) {
            expect(canonicalJson(replica.store.logicalRows())).toBe(expected);
            expect(manualRows(replica)).toEqual(manualRows(left));
          }
        },
        { timeout: 30000 }
      );
    try {
      for (const replica of replicas) {
        const sync = new AutomaticReplicaSync(
          replica.store,
          new LoopbackReplicaProvider(relay.url, relay.token),
          1,
          100
        );
        syncs.push(sync);
        await sync.start();
      }
      await converged();
      const cachedFrames = replicas.map(frameHash);
      const cachedActivity = replicas.map(operationHash);
      for (const replica of replicas) for (let at = 0; at < count; at++) marker(replica, task(at));
      expect(replicas.map(frameHash)).toEqual(cachedFrames);
      third.store.write(db => db.exec("DELETE FROM todo_calendar_mapping"));
      expect(TodoCalendarSyncTable.cleanupOrphanedEvents(third.db)).toBe(count);
      for (let at = 0; at < count; at++) marker(third, task(at));
      expect(replicas.map(frameHash)).toEqual(cachedFrames);
      expect(replicas.map(operationHash)).toEqual(cachedActivity);
      // 本轮业务写入全部同步完成前不让出执行权，两端都基于共同版本作出修改。
      let deleted = 0;
      for (let at = 0; at < count; at++) {
        const a = left.db
          .prepare("SELECT id FROM calendar_event_records WHERE title=?")
          .pluck()
          .get(`b-event-${at}`) as number;
        const b = right.db
          .prepare("SELECT id FROM calendar_event_records WHERE title=?")
          .pluck()
          .get(`b-event-${at}`) as number;
        if (at % 3 === 0) {
          CalendarEventTable.deleteEvent(left.db, a);
          deleted++;
        } else
          left.store.write(db =>
            db
              .prepare("UPDATE calendar_event SET title=?,update_time=? WHERE id=?")
              .run(`merged-${at}`, 3000 + at, a)
          );
        const current = CalendarEventTable.getEventById(right.db, b);
        CalendarEventTable.updateEvent(right.db, { ...current, color: "green" }, false);
      }
      await converged();
      for (const replica of replicas) {
        expect(
          replica.db.prepare("SELECT count(*) FROM calendar_event_records").pluck().get()
        ).toBe(count * 2 - deleted);
        for (let at = 0; at < count; at++) {
          const row = replica.db
            .prepare("SELECT title,color FROM calendar_event_records WHERE title=?")
            .get(at % 3 ? `merged-${at}` : `b-event-${at}`);
          if (at % 3) expect(row).toEqual({ title: `merged-${at}`, color: "green" });
          else expect(row).toBeUndefined();
        }
      }
      const restored = manualEvent(left, "b-event-0");
      await converged();
      for (const replica of replicas) {
        integrity(replica);
        expect(
          replica.db.prepare("SELECT count(*) FROM calendar_event_records").pluck().get()
        ).toBe(count * 2 - deleted + 1);
        expect(
          replica.db
            .prepare("SELECT count(*) FROM calendar_event_origins WHERE kind='todo'")
            .pluck()
            .get()
        ).toBe(count);
        expect(replica.db.prepare("SELECT count(*) FROM todo_calendar_mapping").pluck().get()).toBe(
          count
        );
        expect(
          replica.db
            .prepare(
              "SELECT count(*) FROM calendar_event_records r JOIN calendar_event_origins o ON o.calendar_event_id=r.id WHERE o.kind<>'manual'"
            )
            .pluck()
            .get()
        ).toBe(0);
        expect(
          replica.db
            .prepare("SELECT count(*) FROM calendar_event_records WHERE title='b-event-0'")
            .pluck()
            .get()
        ).toBe(1);
      }
      expect(rollbacks).toBeGreaterThan(0);
      expect(reopens).toBeGreaterThan(0);
      writeFileSync(
        join(directory, "summary.json"),
        JSON.stringify(
          {
            tasks: count,
            initialUserCreates: count * 2,
            concurrentEditsAndDeletes: count * 2,
            deletedRecords: deleted,
            restoredNewLifetimes: 1,
            localMarkersPerDevice: count,
            repeatedRefreshes: count * 3,
            heldFramesRecoveredByHttp: held.length,
            duplicates,
            projectionRollbacks: rollbacks,
            reopens,
            restoredLocalId: restored.id,
            logicalVersionsEqual: true,
            manualProjectionsEqual: true,
            cachesNotPublished: true,
            markerActivityUnchanged: true,
            orphanMarkersCleanedAndRegenerated: count,
            integrity: true,
            fullProfile,
            scope: fullProfile
              ? "three desktop replicas, complete production declarations and real HTTP; actual phone pressure remains unverified"
              : "three desktop replicas and real HTTP; operations/session/content facts outside this explicit calendar authority profile; not actual phone pressure",
          },
          null,
          2
        )
      );
    } finally {
      for (const sync of syncs) await sync.stop();
      await relay.close();
    }
  },
  240000
);

it.runIf(process.env.TAU_STAGE3_BUSINESS_STRESS === "1")(
  "完整声明下周期规则、实例完成改期与番茄钟在离线并发和传输故障后自动收敛，冷重开不重发",
  async () => {
    const directory = resolve("../../output/replica-business/task-calendar-combined", randomUUID());
    mkdirSync(directory, { recursive: true });
    const count = 16;
    const left = await calendarRecordReplica("a", undefined, join(directory, "left.db"), {
      fullProfile: true,
      initialize(db) {
        const group = CalendarGroupTable.getSystemGroup(db);
        CalendarTable.createSystemCalendar(
          db,
          {
            title: "专注",
            color: "blue",
            groupId: group.id,
            descriptionContentId: 0,
            archived: false,
            pinned: false,
            visible: true,
            orderIndex: 0,
          },
          "pomodoro:calendar"
        );
      },
    });
    for (let at = 0; at < count; at++) {
      left.db.transaction(() => {
        TodoItemTable.createWithRecurrence(left.db, {
          groupId: 1,
          title: `recurring-${at}`,
          recurrence: { type: "daily", interval: 1, startDate: dateTime("2026-12-01") },
        });
        TodoItemTable.createItem(left.db, {
          groupId: 1,
          title: `fields-${at}`,
          dueAt: dateTime("2026-12-10"),
        });
        TodoItemTable.createItem(left.db, { groupId: 1, title: `deleted-${at}` });
      })();
    }
    const checkpoint = left.store.checkpoint();
    const rightFile = join(directory, "right.db");
    let right = await calendarRecordReplica("z", checkpoint, rightFile, { fullProfile: true });
    const oracle = await calendarRecordReplica("oracle", checkpoint, join(directory, "oracle.db"), {
      fullProfile: true,
      eventWindow: false,
    });
    for (const frame of left.store.frames()) await right.store.receive(frame);
    right.store.reconcile();
    const item = (side: CalendarRecordReplica, title: string) => {
      const row = side.db.prepare("SELECT id FROM todo_item WHERE title=?").pluck().get(title);
      if (typeof row !== "number") throw new Error("组合验收任务不存在");
      return TodoItemTable.getItemById(side.db, row);
    };
    const engines = new Map([
      [left, new TaskAssistantEngine(left.db)],
      [right, new TaskAssistantEngine(right.db)],
    ]);
    const clock = vi.spyOn(Date, "now").mockReturnValue(dateTime("2026-12-06") + 3600000);
    try {
      for (const [actor, side] of [left, right].entries()) {
        const preset = side.db.transaction(() =>
          PomodoroPresetTable.create(side.db, { name: `focus-${actor}`, mode: "countdown" })
        )();
        for (let at = 0; at < count; at++) {
          const field = item(side, `fields-${at}`),
            recurring = item(side, `recurring-${at}`),
            removed = item(side, `deleted-${at}`);
          side.db.transaction(() => {
            TodoItemTable.updateItem(
              side.db,
              actor === 0
                ? { id: field.id, title: `merged-${at}` }
                : { id: field.id, dueAt: dateTime("2026-12-12") }
            );
            if (actor === 0) TodoItemTable.deleteItemCascade(side.db, { id: removed.id });
            else TodoItemTable.updateItem(side.db, { id: removed.id, title: `late-edit-${at}` });
          })();
          const rule = TodoRecurrenceTable.getRecurrenceByItemId(side.db, {
            todoItemId: recurring.id,
          });
          if (!rule) throw new Error("组合验收周期规则不存在");
          const engine = engines.get(side);
          if (!engine) throw new Error("组合验收业务入口不存在");
          const ref = {
            kind: "todo" as const,
            todoId: recurring.id,
            createdAt: recurring.createTime,
          };
          if (actor === 0) {
            const current = readTask(side.db, ref);
            // 保持同一发生身份，不能用新分段已替代的旧实例检验当前完成状态。
            const result = engine.execute(
              "set_todo_recurrence",
              {
                requestId: `rule-${at}`,
                taskRef: ref,
                revision: current.revision,
                effectiveDate: "2026-12-01",
                rule: { type: "daily", interval: 2, startDate: "2026-12-01" },
              },
              "combined"
            );
            expect(result, JSON.stringify(result.error)).toMatchObject({ status: "succeeded" });
          } else {
            TodoRecurrenceCompletionTable.completeRecurrence(side.db, {
              recurrenceId: rule.id,
              scheduledDate: dateTime("2026-12-09"),
              originalOccurrence: true,
            });
            const current = readTask(side.db, ref),
              series = current.recurrence?.find(segment => segment.effectiveDate <= "2026-12-09");
            if (!series) throw new Error("组合验收周期分段不存在");
            const result = engine.execute(
              "update_todo_occurrence",
              {
                requestId: `reschedule-${at}`,
                taskRef: ref,
                revision: current.revision,
                occurrence: { seriesId: series.seriesId, occurrenceDate: "2026-12-09" },
                action: "reschedule",
                scheduledAt: "2026-12-11",
              },
              "combined"
            );
            expect(result, JSON.stringify(result.error)).toMatchObject({ status: "succeeded" });
          }
          const start = dateTime("2026-12-06") + (10 + actor) * 3600000 + at * 60000;
          PomodoroSessionTable.insertCompletedSession(side.db, {
            presetId: preset.id,
            startTime: start,
            endTime: start + 60000,
            expectedMs: 60000,
            focusMs: 60000,
            pauseTotalMs: 0,
            pauseCount: 0,
            pauses: [],
            status: "completed",
            boundTodoId: recurring.id,
            boundTitle: recurring.title,
          });
        }
      }
    } finally {
      clock.mockRestore();
    }
    const inputs = [...left.store.frames(), ...right.store.frames()];
    for (const frame of inputs.toReversed()) {
      await oracle.store.receive(frame);
      await oracle.store.receive(frame);
    }
    oracle.store.reconcile();
    const relay = await startLocalReplicaRelay({ database: join(directory, "relay.db") });
    const provider = new LoopbackReplicaProvider(relay.url, relay.token);
    let offline = true,
      loseAck = true,
      lostAcks = 0,
      offlineFailures = 0,
      puts = 0;
    const flaky: ReplicaObjectProvider = {
      get: name => provider.get(name),
      list: (...args) => provider.list(...args),
      async putImmutable(name, bytes) {
        if (offline) {
          offlineFailures++;
          throw new Error("REPLICA_HTTP_503");
        }
        puts++;
        await provider.putImmutable(name, bytes);
        if (loseAck && name.includes("/events/")) {
          loseAck = false;
          lostAcks++;
          throw new Error("REPLICA_UPLOAD_ACK_LOST");
        }
      },
    };
    const leftSync = new AutomaticReplicaSync(left.store, flaky, 1, 60000);
    const rightSync = new AutomaticReplicaSync(right.store, flaky, 1, 60000);
    const syncs = [leftSync, rightSync];
    try {
      await expect(leftSync.start()).rejects.toThrow("REPLICA_HTTP_503");
      offline = false;
      await expect(leftSync.flush()).rejects.toThrow("REPLICA_UPLOAD_ACK_LOST");
      await rightSync.start();
      for (let pass = 0; pass < 3; pass++) for (const sync of syncs) await sync.flush();
      const expected = canonicalJson(oracle.store.logicalRows());
      for (const side of [left, right, oracle]) {
        expect(canonicalJson(side.store.logicalRows())).toBe(expected);
        integrity(side);
        expect(side.store.outcomes()).toEqual(oracle.store.outcomes());
        for (let at = 0; at < count; at++) {
          const field = item(side, `merged-${at}`),
            recurring = item(side, `recurring-${at}`);
          expect(field.dueAt).toBe(dateTime("2026-12-12"));
          expect(
            side.db
              .prepare("SELECT 1 FROM todo_item WHERE title IN (?,?)")
              .get(`deleted-${at}`, `late-edit-${at}`)
          ).toBeUndefined();
          const rule = TodoRecurrenceTable.getRecurrenceByItemId(side.db, {
            todoItemId: recurring.id,
          });
          expect(rule?.interval).toBe(2);
          const state = JSON.parse(
            side.db
              .prepare(
                "SELECT state_json FROM todo_occurrence_override WHERE todo_item_id=? AND occurrence_date='2026-12-09'"
              )
              .pluck()
              .get(recurring.id) as string
          );
          expect(state).toMatchObject({
            completedAt: dateTime("2026-12-06") + 3600000,
            skipped: false,
            scheduledAt: "2026-12-11",
          });
          if (!rule) throw new Error("合并后的周期规则不存在");
          expect(
            TodoRecurrenceCompletionTable.getCompletions(side.db, { recurrenceId: rule.id })
          ).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                scheduledDate: dateTime("2026-12-09"),
                completedAt: dateTime("2026-12-06") + 3600000,
                skipped: false,
              }),
            ])
          );
          expect(PomodoroSessionTable.summaryByTodo(side.db, recurring.id)).toEqual({
            count: 2,
            focusMs: 120000,
          });
        }
        expect(
          side.db.prepare("SELECT count(*) FROM pomodoro_calendar_mapping").pluck().get()
        ).toBe(count * 2);
        expect(
          side.db
            .prepare(
              "SELECT count(*) FROM pomodoro_sessions s LEFT JOIN pomodoro_calendar_mapping m ON m.pomodoro_session_id=s.id LEFT JOIN calendar_event e ON e.id=m.calendar_event_id WHERE m.id IS NULL OR e.id IS NULL"
            )
            .pluck()
            .get()
        ).toBe(0);
      }
      for (const sync of syncs) await sync.stop();
      right.store.close();
      right = await calendarRecordReplica("z", undefined, rightFile, { fullProfile: true });
      const reopened = new AutomaticReplicaSync(right.store, flaky, 1, 60000);
      syncs.push(reopened);
      const beforePuts = puts;
      await reopened.start();
      expect(puts).toBe(beforePuts);
      expect(canonicalJson(right.store.logicalRows())).toBe(expected);
      expect(offlineFailures).toBeGreaterThan(0);
      expect(lostAcks).toBe(1);
      writeFileSync(
        join(directory, "summary.json"),
        JSON.stringify(
          {
            fullProfile: true,
            tasksPerScenario: count,
            capturedFrames: inputs.length,
            offlineFailures,
            lostAcks,
            coldPuts: puts - beforePuts,
            independentSql: true,
            reverseDuplicateReplay: true,
            passed: true,
          },
          null,
          2
        )
      );
    } finally {
      for (const sync of syncs) await sync.stop();
      await relay.close();
    }
  },
  240000
);

async function checksum(filename: string) {
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(filename)) hash.update(bytes);
  return hash.digest("hex");
}

it.runIf(
  Boolean(process.env.TAU_REPLICA_BUSINESS_SOURCE) &&
    process.env.TAU_MARKER_ACTIVITY_BUSINESS === "1"
)(
  "真实备份的有正文待办反复重建标记时保留正文与原活动，手动日程仍记录新活动",
  async () => {
    const sourcePath = process.env.TAU_REPLICA_BUSINESS_SOURCE;
    if (!sourcePath) throw new Error("安全来源未指定");
    const sourceChecksum = await checksum(sourcePath);
    const directory = resolve(
      "../../output/replica-business/marker-activity-business",
      randomUUID()
    );
    mkdirSync(directory, { recursive: true });
    const source = new Database(sourcePath, { readonly: true, fileMustExist: true }),
      filename = join(directory, "business.db");
    try {
      await source.backup(filename);
    } finally {
      source.close();
    }
    const db = new Database(filename);
    try {
      const sourceColumns = new Map<string, string[]>();
      const rawDigest = (table: string, until?: number) => {
        const columns =
          sourceColumns.get(table) ??
          (db.pragma(`table_info(${table})`) as { name: string }[]).map(column => column.name);
        sourceColumns.set(table, columns);
        if (!columns.length) throw new Error("保全扫描为空");
        const fields = columns.flatMap((column, index) => [
          `typeof("${column}") AS t${index}`,
          `hex(CAST("${column}" AS BLOB)) AS b${index}`,
        ]);
        const hash = createHash("sha256");
        for (const row of db
          .prepare(
            `SELECT ${fields.join(",")} FROM ${table}${until === undefined ? "" : " WHERE id<=?"} ORDER BY "${columns[0]}"`
          )
          .iterate(...(until === undefined ? [] : [until])))
          hash.update(JSON.stringify(row));
        return hash.digest("hex");
      };
      const high = db.prepare("SELECT max(id) FROM operation").pluck().get() as number,
        originalActivities = rawDigest("operation", high),
        originalContents = rawDigest("contents");
      ensureMainSchema(db);
      const baseHigh = db.prepare("SELECT max(id) FROM operation").pluck().get() as number,
        bodies = rawDigest("contents"),
        snapshots = rawDigest("content_snapshots"),
        calendars = rawDigest("calendar_event"),
        ids = db
          .prepare(
            "SELECT id FROM todo_item t WHERE type='normal' AND description_content_id>0 AND NOT EXISTS(SELECT 1 FROM todo_calendar_mapping m WHERE m.todo_item_id=t.id) AND NOT EXISTS(SELECT 1 FROM calendar_event e WHERE e.todo_item_id=t.id) ORDER BY id"
          )
          .pluck()
          .all() as number[];
      expect(ids.length).toBeGreaterThan(0);
      for (const id of ids)
        db.transaction(() => TodoItemTable.changeItemType(db, { id, type: "deadline" }))();
      const afterUserChange = db.prepare("SELECT max(id) FROM operation").pluck().get();
      let rollbacks = 0,
        cycles = 0;
      for (let round = 0; round < 32; round++) {
        for (const id of ids) {
          const item = TodoItemTable.parse(
            db.prepare("SELECT * FROM todo_item WHERE id=?").get(id) as Parameters<
              typeof TodoItemTable.parse
            >[0]
          );
          TodoCalendarSyncTable.syncTodoItem(db, { todoItem: item });
          TodoCalendarSyncTable.removeTodoItem(db, { todoItemId: id });
          if (round % 8 === 0) {
            db.exec(
              "CREATE TRIGGER fail_business_marker BEFORE INSERT ON todo_calendar_mapping BEGIN SELECT RAISE(ABORT,'business-marker-failure'); END"
            );
            const count = db.prepare("SELECT count(*) FROM calendar_event").pluck().get();
            expect(() => TodoCalendarSyncTable.syncTodoItem(db, { todoItem: item })).toThrow(
              "business-marker-failure"
            );
            expect(db.prepare("SELECT count(*) FROM calendar_event").pluck().get()).toBe(count);
            db.exec("DROP TRIGGER fail_business_marker");
            rollbacks++;
          }
          TodoCalendarSyncTable.syncTodoItem(db, { todoItem: item });
          db.transaction(() => {
            db.prepare("DELETE FROM todo_calendar_mapping WHERE todo_item_id=?").run(id);
            TodoCalendarSyncTable.cleanupOrphanedEvents(db);
          })();
          cycles++;
        }
        if (round % 4 === 3) await setImmediate();
      }
      expect(db.prepare("SELECT max(id) FROM operation").pluck().get()).toBe(afterUserChange);
      for (const id of ids)
        db.transaction(() => TodoItemTable.changeItemType(db, { id, type: "normal" }))();
      const userCalendar = CalendarEventTable.getDefaultUserCalendarId(db);
      if (userCalendar == null) throw new Error("实际资料没有用户日历");
      const userEvent = CalendarEventTable.createEvent(
        db,
        {
          calendarId: userCalendar,
          title: "source activity validation",
          detailContentId: 0,
          startDate: new Date(2026, 0, 1).getTime(),
          endDate: null,
          startTime: null,
          endTime: null,
          color: null,
          allDay: true,
        },
        false
      );
      CalendarEventTable.deleteEvent(db, userEvent.id);
      expect(
        db
          .prepare(
            "SELECT operation_content_type,operation_action,count(*) AS count FROM operation WHERE id>? GROUP BY operation_content_type,operation_action"
          )
          .all(baseHigh)
      ).toEqual([
        { operation_content_type: "calendar_event", operation_action: "delete", count: 1 },
        { operation_content_type: "calendar_event", operation_action: "insert", count: 1 },
      ]);
      expect(rawDigest("operation", high)).toBe(originalActivities);
      expect(rawDigest("contents")).toBe(bodies);
      expect(rawDigest("contents")).toBe(originalContents);
      expect(rawDigest("content_snapshots")).toBe(snapshots);
      expect(rawDigest("calendar_event")).toBe(calendars);
      expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
      expect(db.pragma("foreign_key_check")).toEqual([]);
      expect(await checksum(sourcePath)).toBe(sourceChecksum);
      writeFileSync(
        join(directory, "summary.json"),
        JSON.stringify(
          {
            sourcePath,
            sourceChecksum,
            sourceUnchanged: true,
            actualTasks: ids,
            cycles,
            creationRollbacks: rollbacks,
            newUserActivities: 2,
            sourceTodoTypeChanges: ids.length * 2,
            existingTodoActivityCoverage:
              "Ordinary desktop todo type changes do not currently record operation rows; this test does not add that producer contract.",
            derivedActivities: 0,
            originalActivitiesPreserved: true,
            originalContentsPreserved: true,
            contentSnapshotsPreserved: true,
            originalCalendarRowsPreserved: true,
            rawDigests: { originalActivities, contents: bodies, snapshots, calendars },
            scope:
              "Production source methods on a full isolated backup. Original activity bytes, content/reference counts and calendar history preserved; generic logical transport, full-library activation and real-phone pressure are separate evidence.",
          },
          null,
          2
        )
      );
    } finally {
      db.close();
    }
  },
  240000
);

it.runIf(Boolean(process.env.TAU_REPLICA_BUSINESS_SOURCE))(
  "真实资料隔离副本升级规范日程存储时保留全部原列，旧映射保持 legacy 不被猜测成新事实",
  async () => {
    const sourcePath = process.env.TAU_REPLICA_BUSINESS_SOURCE;
    if (!sourcePath) throw new Error("安全来源未指定");
    const before = await checksum(sourcePath),
      directory = resolve(
        "../../output/replica-business/calendar-authority-business",
        randomUUID()
      ),
      filename = join(directory, "upgraded.db");
    mkdirSync(directory, { recursive: true });
    const source = new Database(sourcePath, { readonly: true, fileMustExist: true });
    try {
      await source.backup(filename);
    } finally {
      source.close();
    }
    const db = new Database(filename);
    try {
      const columns = (
        db.prepare("PRAGMA table_info(calendar_event)").all() as { name: string }[]
      ).map(column => column.name);
      if (!columns.length) throw new Error("实际日程扫描为空");
      const projection = columns
        .flatMap((column, index) => [
          `typeof("${column}") AS t${index}`,
          `hex(CAST("${column}" AS BLOB)) AS b${index}`,
        ])
        .join(",");
      const original = db.prepare(`SELECT ${projection} FROM calendar_event ORDER BY id`).all();
      if (!original.length) throw new Error("实际资料没有日程");
      ensureMainSchema(db);
      expect(db.prepare(`SELECT ${projection} FROM calendar_event ORDER BY id`).all()).toEqual(
        original
      );
      expect(
        db.prepare(`SELECT ${projection} FROM calendar_event_records ORDER BY id`).all()
      ).toEqual(original);
      const origins = db
        .prepare(
          "SELECT kind,count(*) AS count FROM calendar_event_origins GROUP BY kind ORDER BY kind"
        )
        .all();
      expect(db.prepare("SELECT count(*) FROM calendar_event_origins").pluck().get()).toBe(
        original.length
      );
      const changes = db.prepare("SELECT total_changes()").pluck().get();
      ensureMainSchema(db);
      expect(db.prepare("SELECT total_changes()").pluck().get()).toBe(changes);
      expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
      expect(db.pragma("foreign_key_check")).toEqual([]);
      expect(await checksum(sourcePath)).toBe(before);
      writeFileSync(
        join(directory, "summary.json"),
        JSON.stringify(
          {
            sourcePath,
            sourceChecksum: before,
            sourceUnchanged: true,
            events: original.length,
            allOriginalStorageClassesAndBytesPreserved: true,
            canonicalCopiesPreserved: true,
            origins,
            repeatOpenNoWrites: true,
            integrity: true,
            scope:
              "real-library upgrade and preservation only; legacy source proof, content ownership and full activation remain pending",
          },
          null,
          2
        )
      );
    } finally {
      db.close();
    }
  },
  90000
);

it.runIf(process.env.TAU_RECURRENCE_SEGMENT_PRESSURE === "1")(
  "完整规则下未来周期分段与离线旧实例打卡改期自动收敛，保留失活输入且不完成新实例",
  async () => {
    const directory = resolve(
      "../../output/replica-business/recurrence-segment-pressure",
      randomUUID()
    );
    mkdirSync(directory, { recursive: true });
    const left = await calendarRecordReplica("left", undefined, join(directory, "left.db"), {
        fullProfile: true,
      }),
      count = 12;
    const clock = vi.spyOn(Date, "now").mockReturnValue(dateTime("2026-12-06") + 3600000);
    try {
      for (let round = 0; round < count; round++)
        left.db.transaction(() => {
          TodoItemTable.createWithRecurrence(left.db, {
            groupId: 1,
            title: `segments-${round}`,
            recurrence: { type: "daily", interval: 1, startDate: dateTime("2026-12-01") },
          });
        })();
      const checkpoint = left.store.checkpoint();
      let right = await calendarRecordReplica("right", checkpoint, join(directory, "right.db"), {
        fullProfile: true,
      });
      const oracle = await calendarRecordReplica(
        "oracle",
        checkpoint,
        join(directory, "oracle.db"),
        { fullProfile: true, eventWindow: false }
      );
      for (const frame of left.store.frames().toReversed())
        for (const side of [right, oracle]) await side.store.receive(frame);
      for (const side of [right, oracle]) side.store.reconcile();
      const task = (side: CalendarRecordReplica, round: number) => {
        const id = Number(
            side.db
              .prepare("SELECT id FROM todo_item WHERE title=?")
              .pluck()
              .get(`segments-${round}`)
          ),
          item = TodoItemTable.getItemById(side.db, id);
        return { kind: "todo" as const, todoId: id, createdAt: item.createTime };
      };
      const run = (
        side: CalendarRecordReplica,
        round: number,
        name: TaskWriteName,
        requestId: string,
        payload: Record<string, unknown>
      ) => {
        const ref = task(side, round),
          current = readTask(side.db, ref);
        return new TaskAssistantEngine(side.db).execute(
          name,
          {
            requestId,
            taskRef: ref,
            revision: current.revision,
            ...payload,
          },
          "segments"
        );
      };
      let commitFailures = 0;
      const inputs: { round: number; oldSeries: string; newSeries: string; skipped: boolean }[] =
        [];
      for (let round = 0; round < count; round++) {
        const oldSeries = readTask(right.db, task(right, round)).recurrence?.[0]?.seriesId;
        if (!oldSeries) throw new Error("周期共同起点不存在");
        const payload = {
          effectiveDate: "2026-12-10",
          rule: { type: "daily", interval: 2, startDate: "2026-12-10" },
        };
        const amend = () => run(left, round, "set_todo_recurrence", `segment-${round}`, payload);
        if (round % 3 === 0) {
          const rows = left.db
              .prepare("SELECT * FROM todo_recurrence_history ORDER BY series_id")
              .all(),
            item = TodoItemTable.getItemById(left.db, task(left, round).todoId);
          left.db.exec(
            "CREATE TEMP TABLE segment_commit_parent(id INTEGER PRIMARY KEY);CREATE TEMP TABLE segment_commit_child(parent INTEGER REFERENCES segment_commit_parent(id) DEFERRABLE INITIALLY DEFERRED);CREATE TEMP TRIGGER fail_segment_commit AFTER INSERT ON main.todo_recurrence_history BEGIN INSERT INTO segment_commit_child VALUES(-1);END"
          );
          expect(amend()).toMatchObject({ status: "failed" });
          expect(
            left.db.prepare("SELECT * FROM todo_recurrence_history ORDER BY series_id").all()
          ).toEqual(rows);
          expect(TodoItemTable.getItemById(left.db, task(left, round).todoId)).toEqual(item);
          expect(
            left.db
              .prepare("SELECT status FROM task_assistant_operation WHERE request_id=?")
              .pluck()
              .get(`segment-${round}`)
          ).toBe("failed");
          left.db.exec(
            "DROP TRIGGER fail_segment_commit;DROP TABLE segment_commit_child;DROP TABLE segment_commit_parent"
          );
          commitFailures++;
        }
        expect(amend()).toMatchObject({ status: "succeeded" });
        const newSeries = readTask(left.db, task(left, round)).recurrence?.find(
          segment => segment.effectiveDate === "2026-12-10"
        )?.seriesId;
        if (!newSeries || newSeries === oldSeries) throw new Error("新分段未取得独立实例身份");
        expect(
          run(right, round, "set_todo_completed", `before-${round}`, {
            occurrence: { seriesId: oldSeries, occurrenceDate: "2026-12-08" },
            completed: true,
          })
        ).toMatchObject({ status: "succeeded" });
        const skipped = round % 2 === 1;
        expect(
          run(
            right,
            round,
            skipped ? "update_todo_occurrence" : "set_todo_completed",
            `old-future-${round}`,
            {
              occurrence: { seriesId: oldSeries, occurrenceDate: "2026-12-12" },
              ...(skipped ? { action: "skip" } : { completed: true }),
            }
          )
        ).toMatchObject({ status: "succeeded" });
        if (!skipped)
          expect(
            run(right, round, "update_todo_occurrence", `old-reschedule-${round}`, {
              occurrence: { seriesId: oldSeries, occurrenceDate: "2026-12-12" },
              action: "reschedule",
              scheduledAt: "2026-12-13",
            })
          ).toMatchObject({ status: "succeeded" });
        inputs.push({ round, oldSeries, newSeries, skipped });
      }
      const frames = [...left.store.frames(), ...right.store.frames()];
      for (const frame of frames.toReversed()) {
        await oracle.store.receive(frame);
        await oracle.store.receive(frame);
      }
      oracle.store.reconcile();
      const relay = await startLocalReplicaRelay({ database: join(directory, "relay.db") }),
        actual = new LoopbackReplicaProvider(relay.url, relay.token),
        puts: string[] = [];
      let offline = true,
        lost = true,
        lostAcks = 0;
      const provider: ReplicaObjectProvider = {
        get: name => actual.get(name),
        list: (...args) => actual.list(...args),
        async putImmutable(name, bytes) {
          if (offline) throw new Error("segments HTTP 503");
          puts.push(name);
          await actual.putImmutable(name, bytes);
          if (lost) {
            lost = false;
            lostAcks++;
            throw new Error("segments upload acknowledgement lost");
          }
        },
      };
      const syncs = [left, right].map(
        side => new AutomaticReplicaSync(side.store, provider, 1, 60000)
      );
      try {
        await expect(syncs[0].start()).rejects.toThrow("segments HTTP 503");
        offline = false;
        await expect(syncs[0].flush()).rejects.toThrow("segments upload acknowledgement lost");
        await syncs[1].start();
        for (let pass = 0; pass < 3; pass++) for (const sync of syncs) await sync.flush();
        const verify = (side: CalendarRecordReplica, currentComplete: boolean) => {
          integrity(side);
          expect(canonicalJson(side.store.logicalRows())).toBe(
            canonicalJson(oracle.store.logicalRows())
          );
          expect(side.store.outcomes().every(outcome => outcome.status === "applied")).toBe(true);
          for (const input of inputs) {
            const ref = task(side, input.round),
              segments = readTask(side.db, ref).recurrence ?? [],
              oldSeries = segments.find(
                segment => segment.effectiveDate === "2026-12-01"
              )?.seriesId,
              newSeries = segments.find(
                segment => segment.effectiveDate === "2026-12-10"
              )?.seriesId,
              before = readTaskInstance(side.db, ref, "2026-12-08"),
              future = readTaskInstance(side.db, ref, "2026-12-12"),
              states = queryOccurrenceStates(side.db, ref, 10).items;
            expect(oldSeries).toBeTypeOf("string");
            expect(newSeries).toBeTypeOf("string");
            expect(oldSeries).not.toBe(newSeries);
            if (side === left) expect(newSeries).toBe(input.newSeries);
            if (side === right) expect(oldSeries).toBe(input.oldSeries);
            expect(before.occurrence.seriesId).toBe(oldSeries);
            expect(before.completed).toBe(true);
            expect(future.occurrence.seriesId).toBe(newSeries);
            expect(future.completed).toBe(currentComplete);
            expect(future.dueAt).toBe("2026-12-12");
            expect(future.occurrenceState.skipped ?? false).toBe(false);
            const retained = states.find(
              value => value.seriesId === oldSeries && value.originalDate === "2026-12-12"
            );
            expect(retained).toMatchObject({ active: false, state: { skipped: input.skipped } });
            if (!input.skipped) expect(retained?.state.scheduledAt).toBe("2026-12-13");
            expect(states.filter(value => value.active)).toHaveLength(currentComplete ? 2 : 1);
          }
        };
        for (const side of [left, right, oracle]) verify(side, false);
        for (const input of inputs)
          expect(
            run(left, input.round, "set_todo_completed", `new-future-${input.round}`, {
              occurrence: { seriesId: input.newSeries, occurrenceDate: "2026-12-12" },
              completed: true,
            })
          ).toMatchObject({ status: "succeeded" });
        for (let pass = 0; pass < 3; pass++) for (const sync of syncs) await sync.flush();
        for (const frame of left.store.frames().toReversed()) await oracle.store.receive(frame);
        oracle.store.reconcile();
        for (const side of [left, right, oracle]) verify(side, true);
        for (const sync of syncs) await sync.stop();
        right.store.close();
        right = await calendarRecordReplica("right", undefined, join(directory, "right.db"), {
          fullProfile: true,
        });
        const reopened = new AutomaticReplicaSync(right.store, provider, 1, 60000);
        syncs.push(reopened);
        const before = puts.length;
        await reopened.start();
        verify(right, true);
        expect(puts.length - before).toBe(0);
        expect(commitFailures).toBe(4);
        expect(lostAcks).toBe(1);
        writeFileSync(
          join(directory, "summary.json"),
          JSON.stringify(
            {
              passed: true,
              fullProfile: true,
              inputs,
              tasks: count,
              commitFailures,
              lostAcks,
              oldCompletedInstances: count,
              retainedInactiveInstances: count,
              currentCompletedInstances: count,
              reverseDuplicateFrames: frames.length,
              coldPuts: puts.length - before,
            },
            null,
            2
          )
        );
      } finally {
        for (const sync of syncs) await sync.stop();
        await relay.close();
      }
    } finally {
      clock.mockRestore();
    }
  },
  240000
);

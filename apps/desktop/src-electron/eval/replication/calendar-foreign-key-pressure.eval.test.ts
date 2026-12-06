// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import "../../../src/test-setup";
vi.mock("electron");
vi.mock("../../main/modules/video-note-index-queue");
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { canonicalJson } from "@tau/db-schema/replication";
import { AutomaticReplicaSync } from "@tau/database-replication/transport";
import { rememberMainReplicaProfile } from "@tau/database-replication/main/profile-material";
import CalendarTable from "../../main/modules/tables/calendar";
import CalendarEventTable from "../../main/modules/tables/calendar-event";
import TodoItemTable from "../../main/modules/tables/todo-item";
import {
  LoopbackReplicaProvider,
  startLocalReplicaRelay,
} from "../../main/modules/database-replication/local-relay";
import {
  calendarRecordReplica,
  closeCalendarRecordReplicas,
  type CalendarRecordReplica,
} from "./calendar-records-fixture";

afterEach(closeCalendarRecordReplicas);

it.runIf(process.env.TAU_CALENDAR_FOREIGN_KEY_PRESSURE === "1")(
  "完整规则下删除日历与离线新日程的外键竞争自动收敛，原输入保留且其他任务继续同步",
  async () => {
    const directory = resolve(
      "../../output/replica-business/calendar-foreign-key-pressure",
      randomUUID()
    );
    mkdirSync(directory, { recursive: true });
    const count = 24;
    const left = await calendarRecordReplica("a", undefined, join(directory, "left.db"), {
      fullProfile: true,
      initialize(db) {
        for (let at = 0; at < count; at++)
          db.prepare(
            "INSERT INTO calendar(title,color,group_id,create_time,update_time)VALUES(?,'blue',1,?,?)"
          ).run(`foreign-calendar-${at}`, 100 + at, 100 + at);
      },
    });
    const checkpoint = left.store.checkpoint();
    const right = await calendarRecordReplica("b", checkpoint, join(directory, "right.db"), {
      fullProfile: true,
    });
    const thirdFile = join(directory, "third.db");
    let third = await calendarRecordReplica("c", checkpoint, thirdFile, { fullProfile: true });
    const oracle = await calendarRecordReplica("oracle", checkpoint, join(directory, "oracle.db"), {
      fullProfile: true,
      eventWindow: false,
    });
    for (const side of [left, right, third, oracle])
      side.store.write(db => rememberMainReplicaProfile(db, side.store.profile));
    const calendar = (side: CalendarRecordReplica, title: string) => {
      const id = side.db.prepare("SELECT id FROM calendar WHERE title=?").pluck().get(title);
      if (typeof id !== "number") throw new Error("外键压力来源日历缺失");
      return id;
    };
    const titles: string[] = [];
    for (let at = 0; at < count; at++) {
      CalendarTable.deleteCalendar(left.db, calendar(left, `foreign-calendar-${at}`));
      CalendarEventTable.createEvent(
        right.db,
        {
          calendarId: calendar(right, `foreign-calendar-${at}`),
          title: `offline-event-${at}`,
          detailContentId: 0,
          startDate: Date.UTC(2026, 11, 7),
          endDate: Date.UTC(2026, 11, 7),
          startTime: 60,
          endTime: 120,
          allDay: false,
          color: null,
        },
        false
      );
      for (const [actor, side] of [left, right].entries()) {
        const title = `foreign-independent-${actor}-${at}`;
        TodoItemTable.createItem(side.db, { groupId: 1, title });
        titles.push(title);
      }
    }
    const inputs = [...left.store.frames(), ...right.store.frames()];
    const originals = [left, right].flatMap(
      side =>
        side.store.driver.db.prepare("SELECT id,payload FROM replica_events ORDER BY id").all() as {
          id: string;
          payload: Buffer;
        }[]
    );
    writeFileSync(
      join(directory, "original-inputs.json"),
      JSON.stringify(
        originals.map(row => ({
          id: row.id,
          sha256: createHash("sha256").update(row.payload).digest("hex"),
        })),
        null,
        2
      )
    );
    let rollbacks = 0;
    const held = inputs.filter((_frame, index) => index % 11 === 0);
    const available = inputs.filter((_frame, index) => index % 11 !== 0).reverse();
    for (let at = 0; at < available.length; at += 8) {
      for (const frame of available.slice(at, at + 8)) {
        await third.store.receive(frame);
        await third.store.receive(frame);
      }
      if (at % 24 === 0) {
        const before = canonicalJson(third.store.logicalRows());
        const apply = third.store.driver.apply.bind(third.store.driver);
        third.store.driver.apply = bytes => {
          apply(bytes);
          throw new Error("after-foreign-key-apply");
        };
        try {
          expect(() => third.store.reconcile()).toThrow("after-foreign-key-apply");
        } finally {
          third.store.driver.apply = apply;
        }
        expect(canonicalJson(third.store.logicalRows())).toBe(before);
        rollbacks++;
      }
      third.store.reconcile();
    }
    const relay = await startLocalReplicaRelay({ database: join(directory, "relay.db") });
    const provider = new LoopbackReplicaProvider(relay.url, relay.token);
    let offline = true,
      loseAck = true,
      lostAcks = 0;
    const syncs: AutomaticReplicaSync[] = [];
    const converge = async () => {
      for (const sync of syncs) await sync.flush();
      for (const sync of syncs) await sync.flush();
      const expected = canonicalJson(left.store.logicalRows());
      for (const side of [right, third])
        expect(canonicalJson(side.store.logicalRows())).toBe(expected);
    };
    try {
      const flaky = new AutomaticReplicaSync(
        left.store,
        {
          get: name =>
            offline ? Promise.reject(new Error("REPLICA_HTTP_503")) : provider.get(name),
          list: prefix =>
            offline ? Promise.reject(new Error("REPLICA_HTTP_503")) : provider.list(prefix),
          changes: input =>
            offline ? Promise.reject(new Error("REPLICA_HTTP_503")) : provider.changes(input),
          async putImmutable(name, bytes) {
            if (offline) throw new Error("REPLICA_HTTP_503");
            await provider.putImmutable(name, bytes);
            if (loseAck) {
              loseAck = false;
              lostAcks++;
              throw new Error("REPLICA_HTTP_503");
            }
          },
        },
        1,
        60000
      );
      syncs.push(flaky);
      await expect(flaky.start()).rejects.toThrow("REPLICA_HTTP_503");
      offline = false;
      await expect(flaky.flush()).rejects.toThrow("REPLICA_HTTP_503");
      await flaky.flush();
      for (const side of [right, third]) {
        const sync = new AutomaticReplicaSync(side.store, provider, 1, 60000);
        syncs.push(sync);
        await sync.start();
      }
      await converge();
      for (const [at, side] of [left, right, third].entries()) {
        const title = `foreign-after-conflict-${at}`;
        TodoItemTable.createItem(side.db, { groupId: 1, title });
        titles.push(title);
      }
      await converge();
      for (const frame of left.store.frames().reverse()) {
        await oracle.store.receive(frame);
        await oracle.store.receive(frame);
      }
      oracle.store.reconcile();
      await syncs[2].stop();
      third.store.close();
      third = await calendarRecordReplica("c", undefined, thirdFile, { fullProfile: true });
      let coldPuts = 0;
      const cold = new AutomaticReplicaSync(
        third.store,
        {
          get: provider.get.bind(provider),
          list: provider.list.bind(provider),
          changes: provider.changes.bind(provider),
          async putImmutable(name, bytes) {
            coldPuts++;
            await provider.putImmutable(name, bytes);
          },
        },
        1,
        60000
      );
      syncs.push(cold);
      await cold.start();
      await cold.flush();
      expect(coldPuts).toBe(0);
      for (const side of [left, right, third, oracle]) {
        expect(
          side.db.prepare("SELECT title FROM calendar WHERE title LIKE 'foreign-calendar-%'").all()
        ).toEqual([]);
        expect(
          side.db
            .prepare("SELECT title FROM calendar_event_records WHERE title LIKE 'offline-event-%'")
            .all()
        ).toEqual([]);
        expect(
          side.db
            .prepare("SELECT title FROM todo_item WHERE title LIKE 'foreign-%' ORDER BY title")
            .pluck()
            .all()
        ).toEqual([...titles].sort());
        expect(canonicalJson(side.store.logicalRows())).toBe(
          canonicalJson(oracle.store.logicalRows())
        );
        expect(side.store.outcomes().filter(row => row.status === "conflict")).toHaveLength(count);
        for (const original of originals) {
          const payload = side.store.driver.db
            .prepare("SELECT payload FROM replica_events WHERE id=?")
            .pluck()
            .get(original.id);
          expect(payload).toEqual(original.payload);
        }
        expect(side.db.pragma("integrity_check", { simple: true })).toBe("ok");
        expect(side.db.pragma("foreign_key_check")).toEqual([]);
      }
      for (const sync of [syncs[0], syncs[1], cold]) expect(sync.status.phase).toBe("idle");
      writeFileSync(
        join(directory, "summary.json"),
        JSON.stringify(
          {
            passed: true,
            fullDeclaredProfile: true,
            directory,
            foreignKeyRaces: count,
            independentTaskTitles: titles,
            originals: originals.length,
            originalInputsByteEqual: true,
            reverseDuplicateInputs: available.length,
            heldFramesRecoveredByHttp: held.length,
            applyThenThrowRollbacks: rollbacks,
            lostAcks,
            coldPuts,
            fullReplayEqual: true,
            physicalPhone: false,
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

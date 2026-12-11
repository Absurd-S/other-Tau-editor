import calendarDeclarations from "@tau/db-schema/schema/main/58_calendar_event_records.replication";
import { mainReplicaStoreOptions } from "@tau/database-replication/main/storage";
import Database from "better-sqlite3";
import type {
  ReplicaCheckpoint,
  ReplicationProfile,
  TablePolicy,
} from "@tau/db-schema/replication";
import taskDeclarations from "@tau/db-schema/schema/main/50_learning.replication";
import recurrenceDeclarations from "@tau/db-schema/schema/main/51_task_assistant.replication";
import recoveryDeclarations from "@tau/db-schema/schema/main/57_recovery_records.replication";
import { jsonValueReplicaCodec } from "@tau/collaboration/replication";
import {
  patchOccurrenceState,
  type TaskOccurrencePatch,
  type TaskRecurrenceRule,
} from "@tau/shared/task-assistant";
import { ensureMainSchema } from "../../main/modules/main-schema";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { ReplicaStore } from "@tau/database-replication/store";
import { managedReplicaDatabase } from "../../main/modules/database-replication/managed";
import { mainReplicaCodecs } from "@tau/database-replication/main/codecs";
import {
  amendSegments,
  independentSegments,
  independentStates,
  storeSegments,
} from "../../main/modules/task-assistant/recurrence";

const stores: ReplicaStore[] = [];
export function closeRecurrenceReplicas() {
  for (const store of stores.splice(0)) if (store.driver.db.open) store.close();
}
const declarations = { ...taskDeclarations, ...recurrenceDeclarations, ...calendarDeclarations };
export const initialRule: TaskRecurrenceRule = {
  type: "daily",
  interval: 1,
  startDate: "2026-01-01",
  endDate: null,
  maxOccurrences: null,
};
export async function recurrenceReplica(
  actor: string,
  checkpoint?: ReplicaCheckpoint,
  filename = ":memory:",
  options: {
    count?: number;
    context?: { day: string };
    permissive?: boolean;
    recoveryRecords?: boolean;
    schedules?: boolean;
    schema?: ReplicationProfile;
    fault?: { afterProjection: boolean; tripped: number };
    initialize?(db: Database.Database): void;
  } = {}
) {
  const db = new Database(filename);
  ensureMainSchema(db);
  if (options.schema) {
    if (!checkpoint || !options.schema.definition)
      throw new Error("join schema requires checkpoint");
    const definition = options.schema.definition;
    const factNames = new Set(options.schema.tables.map(table => table.name));
    for (const table of definition.catalog.filter(
      table => factNames.has(table.name) || definition.policies[table.name]?.scope === "projection"
    )) {
      if (db.prepare(`SELECT count(*) FROM "${table.name}"`).pluck().get() !== 0)
        throw new Error("join schema target must be empty");
      db.exec(`DROP TABLE "${table.name}";${table.sql};`);
      for (const item of table.indexes) {
        db.exec(`DROP INDEX IF EXISTS "${item.name}"`);
        db.exec(item.sql);
      }
      for (const item of table.triggers) {
        db.exec(`DROP TRIGGER IF EXISTS "${item.name}"`);
        db.exec(item.sql);
      }
    }
  }
  if (
    !checkpoint &&
    !db.prepare("SELECT 1 FROM todo_item WHERE title='replica-projection-0'").get()
  ) {
    const group = db
      .prepare(
        "INSERT INTO todo_group(title,create_time,update_time)VALUES('replica-projection',1,1)"
      )
      .run().lastInsertRowid;
    for (let at = 0; at < (options.count ?? 1); at++) {
      const id = db
        .prepare(
          "INSERT INTO todo_item(group_id,title,type,create_time,update_time)VALUES(?,?,'recurring',?,?)"
        )
        .run(group, `replica-projection-${at}`, 100 + at, 100 + at).lastInsertRowid;
      db.prepare(
        "INSERT INTO todo_recurrence_history(series_id,todo_item_id,todo_created_at,effective_date,rule_json,create_time) VALUES(?,?,?,?,?,?)"
      ).run(
        `initial:${id}:${100 + at}`,
        id,
        100 + at,
        "2026-01-01",
        JSON.stringify(initialRule),
        100 + at
      );
    }
  }
  options.initialize?.(db);
  const driver = new ReplicaDriver({}, db);
  const policies: Record<string, TablePolicy> = Object.fromEntries(
    readReplicationCatalog(db).map(table => [table.name, { scope: "local" }])
  );
  for (const table of [
    "todo_group",
    "todo_item",
    "todo_recurrence_history",
    "todo_occurrence_override",
  ] as const)
    policies[table] = declarations[table].policy;
  if (options.recoveryRecords)
    for (const [name, declaration] of Object.entries(recoveryDeclarations))
      policies[name] = declaration.policy;
  if (options.schedules) {
    for (const name of [
      "calendar_group",
      "calendar",
      "calendar_event_records",
      "calendar_event_origins",
      "calendar_event",
      "todo_calendar_mapping",
      "todo_schedule_occurrence",
      "pomodoro_presets",
      "pomodoro_sessions",
      "pomodoro_calendar_mapping",
    ] as const)
      policies[name] = declarations[name].policy;
    for (const [table, column] of [
      ["calendar", "description_content_id"],
      ["calendar_event_records", "detail_content_id"],
    ]) {
      const policy = policies[table];
      policies[table] = {
        ...policy,
        columnScopes: { ...policy.columnScopes, [column]: "local" },
        references: policy.references?.filter(reference => !reference.columns.includes(column)),
      };
    }
  }
  policies.todo_item = {
    ...policies.todo_item,
    columnScopes: { description_content_id: "local" },
    references: policies.todo_item.references?.filter(
      reference => !reference.columns.includes("description_content_id")
    ),
  };
  policies.todo_recurrence_history = {
    ...policies.todo_recurrence_history,
    codecs: { rule_json: "task-recurrence@1" },
  };
  for (const table of [
    "todo_recurrence",
    "todo_recurrence_completion",
    "todo_recurrence_projection_state",
  ])
    policies[table] = { scope: "projection" };
  try {
    const store = await ReplicaStore.open(
      driver,
      { source: "recurrence-projection", epoch: "epoch", actor },
      policies,
      checkpoint,
      undefined,
      options.permissive
        ? { ...mainReplicaCodecs, "task-recurrence@1": jsonValueReplicaCodec() }
        : mainReplicaCodecs,
      options.permissive
        ? {}
        : {
            projector: (database, profile) => {
              const create = mainReplicaStoreOptions(policies, {
                taskDay: () => options.context?.day ?? "2026-06-01",
              }).projector!;
              const projector = create(database, profile);
              return {
                tables: projector.tables,
                apply(changes) {
                  const tables = projector.apply(changes);
                  if (tables.length && options.fault?.afterProjection) {
                    options.fault.tripped++;
                    throw new Error("after-recurrence-projection");
                  }
                  return tables;
                },
              };
            },
          }
    );
    store.reconcile();
    stores.push(store);
    return { store, db: managedReplicaDatabase(store) };
  } catch (error) {
    driver.close();
    throw error;
  }
}
export type RecurrenceReplica = Awaited<ReturnType<typeof recurrenceReplica>>;
export function owner(replica: RecurrenceReplica, at = 0) {
  const row = replica.db
    .prepare("SELECT id,create_time FROM todo_item WHERE title=?")
    .get(`replica-projection-${at}`) as { id: number; create_time: number };
  if (!row) throw new Error("周期模拟目标不存在");
  return { kind: "todo" as const, todoId: row.id, createdAt: row.create_time };
}
export function writeRule(
  replica: RecurrenceReplica,
  date: string,
  rule: TaskRecurrenceRule | null,
  at = 0
) {
  const ref = owner(replica, at);
  replica.store.write(() =>
    storeSegments(replica.db, ref, amendSegments(independentSegments(replica.db, ref), date, rule))
  );
}
export function writeState(
  replica: RecurrenceReplica,
  patch: TaskOccurrencePatch,
  at = 0,
  day = "2026-02-01",
  now = 1000 + at
) {
  const ref = owner(replica, at),
    segment = independentSegments(replica.db, ref).findLast(value => value.effectiveDate <= day);
  if (!segment) throw new Error("周期模拟缺少分段");
  const state = patchOccurrenceState(
    independentStates(replica.db, ref)[`${segment.seriesId}/${day}`] ?? {},
    patch,
    now
  );
  replica.store.write(db =>
    db
      .prepare(
        "INSERT INTO todo_occurrence_override VALUES(?,?,?,?,?,?) ON CONFLICT(todo_item_id,todo_created_at,series_id,occurrence_date) DO UPDATE SET state_json=excluded.state_json,update_time=excluded.update_time"
      )
      .run(ref.todoId, ref.createdAt, segment.seriesId, day, JSON.stringify(state), 2000 + at)
  );
}
export function projectionRows(replica: RecurrenceReplica) {
  return replica.db
    .prepare(
      "SELECT i.title,r.type,r.interval,r.start_date,r.end_date,r.weekdays,r.month_day,r.year_month,r.year_day,r.exclude_holidays,r.max_occurrences,r.create_time AS rule_create_time,r.update_time AS rule_update_time,c.scheduled_date,c.completed_at,c.skipped,c.create_time AS completion_created_at FROM todo_item i LEFT JOIN todo_recurrence r ON r.todo_item_id=i.id LEFT JOIN todo_recurrence_completion c ON c.recurrence_id=r.id WHERE i.title LIKE 'replica-projection-%' ORDER BY i.title,c.scheduled_date"
    )
    .all();
}
export async function deliver(
  source: RecurrenceReplica,
  target: RecurrenceReplica,
  reverse = false
) {
  const frames = source.store.frames();
  if (reverse) frames.reverse();
  for (const frame of frames) await target.store.receive(frame);
  target.store.reconcile();
}

import type { MainReplicationDeclarations } from "../../main-replication";

export default {
  calendar_event_recurrence: {
    policy: {
      identity: "keyed",
      identityKey: ["event_id"],
      references: [
        { columns: ["event_id"], targetTable: "calendar_event_records", targetColumns: ["id"] },
      ],
      atomicGroups: [
        [
          "type",
          "interval",
          "weekdays",
          "month_day",
          "month_nth",
          "month_weekday",
          "year_month",
          "year_day",
          "end_date",
          "max_occurrences",
        ],
      ],
      triggerRoles: {
        dc_calendar_event_recurrence_insert: "notification",
        dc_calendar_event_recurrence_update: "notification",
        dc_calendar_event_recurrence_delete: "notification",
      },
    },
  },
  calendar_event_exception: {
    policy: {
      identity: "keyed",
      identityKey: ["event_id", "occurrence_date"],
      references: [
        { columns: ["event_id"], targetTable: "calendar_event_records", targetColumns: ["id"] },
        {
          columns: ["override_event_id"],
          targetTable: "calendar_event_records",
          targetColumns: ["id"],
        },
      ],
      atomicGroups: [["is_deleted", "override_event_id"]],
      triggerRoles: {
        dc_calendar_event_exception_insert: "notification",
        dc_calendar_event_exception_update: "notification",
        dc_calendar_event_exception_delete: "notification",
      },
    },
  },
  calendar_event_note_link: {
    policy: {
      references: [
        { columns: ["event_id"], targetTable: "calendar_event_records", targetColumns: ["id"] },
        { columns: ["content_id"], targetTable: "contents", targetColumns: ["id"], retains: true },
      ],
      atomicGroups: [["title", "type"]],
      triggerRoles: {
        dc_calendar_event_note_link_insert: "notification",
        dc_calendar_event_note_link_update: "notification",
        dc_calendar_event_note_link_delete: "notification",
      },
    },
  },
  reminder_delivery: { policy: { scope: "local" } },
  document_reminder_delivery: { policy: { scope: "local" } },
  task_assistant_content_pin: {
    policy: { scope: "local" },
  },
  task_assistant_operation: {
    policy: {
      identity: "natural",
      codecs: { execution_origin: "task-execution-origin@1" },
      atomicGroups: [
        [
          "batch_id",
          "request_id",
          "execution_origin",
          "tool_name",
          "request_hash",
          "request_json",
          "conversation_key",
          "status",
          "phase",
          "before_json",
          "after_json",
          "result_json",
          "error_json",
          "create_time",
          "update_time",
          "undo_until",
        ],
      ],
    },
  },
  doc_task_calendar_link: {
    policy: {
      identity: "natural",
      codecs: { task_id: "document-task-link@1" },
      references: [
        {
          columns: ["calendar_event_id"],
          targetTable: "calendar_event_records",
          targetColumns: ["id"],
        },
        {
          columns: ["content_id", "content_created_at"],
          targetTable: "contents",
          targetColumns: ["id", "create_time"],
        },
      ],
      atomicGroups: [
        [
          "content_id",
          "content_created_at",
          "task_id",
          "series_id",
          "occurrence_date",
          "create_time",
        ],
      ],
      triggerRoles: {
        dc_doc_task_calendar_link_insert: "notification",
        dc_doc_task_calendar_link_update: "notification",
        dc_doc_task_calendar_link_delete: "notification",
      },
    },
  },
  todo_recurrence_projection_state: { policy: { scope: "projection" } },
  todo_schedule_occurrence: {
    policy: {
      identity: "natural",
      codecs: { occurrence_date: "task-schedule@1" },
      references: [
        {
          columns: ["calendar_event_id"],
          targetTable: "calendar_event_records",
          targetColumns: ["id"],
        },
        {
          columns: ["series_id"],
          targetTable: "todo_recurrence_history",
          targetColumns: ["series_id"],
        },
      ],
      atomicGroups: [["series_id", "occurrence_date"]],
      triggerRoles: {
        dc_todo_schedule_occurrence_delete: "notification",
        dc_todo_schedule_occurrence_insert: "notification",
        dc_todo_schedule_occurrence_update: "notification",
      },
    },
  },
  todo_recurrence_history: {
    storage: "task-recurrence",
    policy: {
      identity: "keyed",
      identityKey: ["todo_item_id", "todo_created_at", "effective_date"],
      references: [
        {
          columns: ["todo_item_id", "todo_created_at"],
          targetTable: "todo_item",
          targetColumns: ["id", "create_time"],
        },
      ],
      codecs: { rule_json: "task-recurrence@1" },
      atomicGroups: [["rule_create_time", "rule_update_time"]],
      triggerRoles: {
        dc_todo_recurrence_history_delete: "notification",
        dc_todo_recurrence_history_insert: "notification",
        dc_todo_recurrence_history_update: "notification",
      },
    },
  },
  todo_occurrence_override: {
    policy: {
      identity: "natural",
      codecs: { state_json: "task-occurrence@2" },
      references: [
        {
          columns: ["todo_item_id", "todo_created_at", "series_id"],
          targetTable: "todo_recurrence_history",
          targetColumns: ["todo_item_id", "todo_created_at", "series_id"],
        },
      ],
      triggerRoles: {
        dc_todo_occurrence_override_delete: "notification",
        dc_todo_occurrence_override_insert: "notification",
        dc_todo_occurrence_override_update: "notification",
      },
    },
  },
  item_reminder: {
    policy: {
      identity: "natural",
      references: [
        {
          columns: ["owner_id"],
          targetTable: "todo_item",
          targetColumns: ["id"],
          discriminator: "owner_type",
          variants: { todo: "todo_item", event: "calendar_event_records" },
        },
      ],
      triggerRoles: {
        dc_item_reminder_delete: "notification",
        dc_item_reminder_insert: "notification",
        dc_item_reminder_update: "notification",
      },
    },
  },
} satisfies MainReplicationDeclarations;

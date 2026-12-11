import calendarDeclarations from "@tau/db-schema/schema/main/58_calendar_event_records.replication";
import type Database from "better-sqlite3";
import declarations from "@tau/db-schema/schema/main/50_learning.replication";
import assistantDeclarations from "@tau/db-schema/schema/main/51_task_assistant.replication";
import { noteValidationPolicies } from "../../main/modules/database-replication/content-validation";
import { readReplicationCatalog } from "@tau/database-replication/catalog";

export function documentTaskPolicies(db: Database.Database, calendars = false) {
  const policies = noteValidationPolicies(readReplicationCatalog(db), false, true);
  policies.doc_task_settings = declarations.doc_task_settings.policy;
  policies.doc_task_group_names = declarations.doc_task_group_names.policy;
  if (calendars) {
    policies.doc_task_calendar_link = assistantDeclarations.doc_task_calendar_link.policy;
    for (const name of ["calendar_group", "calendar", "calendar_event"] as const)
      policies[name] = declarations[name].policy;
    policies.calendar_event_records = calendarDeclarations.calendar_event_records.policy;
    policies.calendar_event_origins = calendarDeclarations.calendar_event_origins.policy;
    policies.todo_calendar_mapping = declarations.todo_calendar_mapping.policy;
    policies.pomodoro_calendar_mapping = { scope: "projection" };
  }
  return policies;
}
